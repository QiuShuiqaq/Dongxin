import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ApiError } from '../http/apiError.js';
import { pageProductionVoiceHistory, summarizeProductionVoiceUsage } from '../repositories/productionVoiceHistory.repository.js';
import { DeviceVolumeSchema, getDeviceVolume, saveDeviceVolume } from '../repositories/deviceVolume.repository.js';
import {
  activeVoiceInterestTopics,
  clearDeviceVoiceMemory,
  getDeviceVoicePersonalization,
  patchDeviceVoicePersonalization,
  ReplyStyleSchema,
} from '../repositories/deviceVoicePersonalization.repository.js';
import { isOperationalDevice } from '../runtime/operationsDeviceVisibility.js';
import { getDevice } from '../services/deviceRegistry.service.js';
import { getDefaultProviderForService } from '../services/provider.service.js';
import { getOperationsDeviceVoiceTimeline } from '../services/deviceVoiceDiagnostics.service.js';
import { requireOperationsRole } from '../services/operationsAuth.service.js';
import { isSupportedTtsVoice } from '../services/ttsVoiceCatalog.js';
import { getAudioTest, stopAudioTest, testTts } from '../services/voiceModuleTest.service.js';
import { getVoiceTestSessions } from '../services/voiceTest.service.js';
import {
  getOperationsDeviceDiagnostics,
  issueOperationsDeviceCommand,
  requestOperationsDeviceDisconnect,
  OPERATIONS_COMMAND_INTENTS,
} from '../services/operationsDevice.service.js';

const ParamsSchema = z.object({ deviceId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) });
const DateSchema = z.iso.date();
const UsageQuerySchema = z.object({ from: DateSchema.optional(), to: DateSchema.optional() });
const VoiceHistoryQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  result: z.enum(['COMPLETED', 'FAILED']).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
}).superRefine((value, context) => {
  if (value.from && value.to && Date.parse(value.from) > Date.parse(value.to)) {
    context.addIssue({ code: 'custom', path: ['from'], message: 'from must not be later than to' });
  }
});
const VoiceTimelineQuerySchema = z.object({
  since: z.string().datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const CommandSchema = z.object({
  intent: z.enum(OPERATIONS_COMMAND_INTENTS),
  slots: z.object({ durationMinutes: z.number().int().min(1).max(120) }).strict().optional(),
  confirmDeviceId: z.string().min(1).optional(),
  reason: z.string().trim().min(5).max(500).optional(),
  operatorConfirmedOnsite: z.literal(true).optional(),
}).strict().superRefine((body, context) => {
  if (body.intent === 'SET_TIMER' && body.slots?.durationMinutes === undefined) {
    context.addIssue({ code: 'custom', path: ['slots', 'durationMinutes'], message: 'Timer duration is required' });
  } else if (body.intent !== 'SET_TIMER' && body.slots !== undefined) {
    context.addIssue({ code: 'custom', path: ['slots'], message: 'Slots are only supported for SET_TIMER' });
  }
});
const DisconnectSchema = z.object({
  confirmDeviceId: z.string().min(1),
  reason: z.string().trim().min(5).max(500),
}).strict();
const VoicePreferencePatchSchema = z.object({
  volumePercent: DeviceVolumeSchema.optional(),
  ttsVoice: z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/).nullable().optional(),
  replyStyle: ReplyStyleSchema.optional(),
  memoryEnabled: z.boolean().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, 'At least one preference is required');
const PlaybackTestSchema = z.object({
  text: z.string().trim().min(1).max(100),
  voice: z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/).optional(),
  volumePercent: DeviceVolumeSchema,
}).strict();
const PlaybackTestParamsSchema = ParamsSchema.extend({ testId: z.string().uuid() });

async function requireVoiceDevice(deviceId: string) {
  const device = await getDevice(deviceId);
  if (!isOperationalDevice(device)) throw new ApiError(404, 'DEVICE_NOT_FOUND', 'Device is not available');
}

async function voicePreferences(deviceId: string) {
  const { ttsVoice, replyStyle, memoryEnabled } = await getDeviceVoicePersonalization(deviceId);
  return { deviceId, volumePercent: await getDeviceVolume(deviceId), ttsVoice, replyStyle, memoryEnabled };
}

export async function registerOperationsDeviceRoutes(server: FastifyInstance): Promise<void> {
  server.get('/api/operations/devices/:deviceId/voice-preferences', async (request, reply) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN', 'EDITOR', 'REVIEWER']);
    const { deviceId } = ParamsSchema.parse(request.params);
    await requireVoiceDevice(deviceId);
    reply.header('Cache-Control', 'no-store');
    return voicePreferences(deviceId);
  });

  server.put('/api/operations/devices/:deviceId/voice-preferences', async (request, reply) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const { deviceId } = ParamsSchema.parse(request.params);
    await requireVoiceDevice(deviceId);
    const { volumePercent, ...personalization } = VoicePreferencePatchSchema.parse(request.body);
    if (personalization.ttsVoice) {
      const provider = await getDefaultProviderForService('TTS');
      if (!provider) throw new ApiError(422, 'TTS_PROVIDER_UNAVAILABLE', 'No default TTS provider is configured');
      if (!isSupportedTtsVoice(provider, personalization.ttsVoice)) {
        throw new ApiError(422, 'TTS_VOICE_UNSUPPORTED', 'Selected voice is not supported by the default TTS provider');
      }
    }
    if (Object.keys(personalization).length) await patchDeviceVoicePersonalization(deviceId, personalization);
    if (volumePercent !== undefined) await saveDeviceVolume(deviceId, volumePercent);
    reply.header('Cache-Control', 'no-store');
    return voicePreferences(deviceId);
  });

  server.get('/api/operations/devices/:deviceId/voice-memory', async (request, reply) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN', 'EDITOR', 'REVIEWER']);
    const { deviceId } = ParamsSchema.parse(request.params);
    await requireVoiceDevice(deviceId);
    const preference = await getDeviceVoicePersonalization(deviceId);
    const activeTopics = new Set(activeVoiceInterestTopics(preference));
    reply.header('Cache-Control', 'no-store');
    return { deviceId, memoryEnabled: preference.memoryEnabled, topics: preference.topics.filter((item) => activeTopics.has(item.topic)) };
  });

  server.delete('/api/operations/devices/:deviceId/voice-memory', async (request, reply) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const { deviceId } = ParamsSchema.parse(request.params);
    await requireVoiceDevice(deviceId);
    reply.header('Cache-Control', 'no-store');
    return clearDeviceVoiceMemory(deviceId);
  });

  server.post('/api/operations/devices/:deviceId/tts-playback-test', async (request, reply) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const { deviceId } = ParamsSchema.parse(request.params);
    const body = PlaybackTestSchema.parse(request.body);
    await requireVoiceDevice(deviceId);
    const activeSession = (await getVoiceTestSessions(deviceId))
      .some((session) => !['COMPLETED', 'CANCELLED', 'FAILED'].includes(session.status));
    if (activeSession) throw new ApiError(409, 'VOICE_TEST_ALREADY_RUNNING', 'Stop the active voice test before device playback');
    if (body.voice) {
      const provider = await getDefaultProviderForService('TTS');
      if (!provider || !isSupportedTtsVoice(provider, body.voice)) {
        throw new ApiError(422, 'TTS_VOICE_UNSUPPORTED', 'Selected voice is not supported by the default TTS provider');
      }
    }
    reply.header('Cache-Control', 'no-store');
    return testTts({ ...body, deviceId, target: 'DEVICE', listenAfterPlayback: false });
  });

  server.get('/api/operations/devices/:deviceId/tts-playback-test/:testId', async (request, reply) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const { deviceId, testId } = PlaybackTestParamsSchema.parse(request.params);
    await requireVoiceDevice(deviceId);
    const record = getAudioTest(testId);
    if (record.deviceId !== deviceId) throw new ApiError(404, 'AUDIO_TEST_NOT_FOUND', 'Playback test is not available for this device');
    reply.header('Cache-Control', 'no-store');
    return record;
  });

  server.post('/api/operations/devices/:deviceId/tts-playback-test/:testId/stop', async (request, reply) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const { deviceId, testId } = PlaybackTestParamsSchema.parse(request.params);
    await requireVoiceDevice(deviceId);
    if (getAudioTest(testId).deviceId !== deviceId) {
      throw new ApiError(404, 'AUDIO_TEST_NOT_FOUND', 'Playback test is not available for this device');
    }
    reply.header('Cache-Control', 'no-store');
    return stopAudioTest(testId);
  });

  server.get('/api/operations/devices/:deviceId/diagnostics', async (request, reply) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const { deviceId } = ParamsSchema.parse(request.params);
    reply.header('Cache-Control', 'no-store');
    return getOperationsDeviceDiagnostics(deviceId);
  });

  server.get('/api/operations/devices/:deviceId/voice-timeline', async (request, reply) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const { deviceId } = ParamsSchema.parse(request.params);
    const query = VoiceTimelineQuerySchema.parse(request.query);
    const since = query.since ?? new Date(Date.now() - 24 * 60 * 60_000).toISOString();
    reply.header('Cache-Control', 'no-store');
    return getOperationsDeviceVoiceTimeline(deviceId, since, query.limit);
  });

  server.get('/api/operations/devices/:deviceId/voice-history', async (request, reply) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const { deviceId } = ParamsSchema.parse(request.params);
    const query = VoiceHistoryQuerySchema.parse(request.query);
    await requireVoiceDevice(deviceId);
    reply.header('Cache-Control', 'no-store');
    return pageProductionVoiceHistory({ deviceId, ...query });
  });

  server.get('/api/operations/devices/:deviceId/usage', async (request, reply) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const { deviceId } = ParamsSchema.parse(request.params);
    const query = UsageQuerySchema.parse(request.query);
    const today = new Date().toISOString().slice(0, 10);
    const from = query.from ?? new Date(Date.now() - 29 * 86_400_000).toISOString().slice(0, 10);
    const to = query.to ?? today;
    if (from > to || to > today || Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`) > 365 * 86_400_000) {
      throw new z.ZodError([{ code: 'custom', path: ['from'], message: 'Choose a valid UTC date range of at most 365 days' }]);
    }
    await getDevice(deviceId);
    reply.header('Cache-Control', 'no-store');
    return summarizeProductionVoiceUsage(deviceId, from, to);
  });

  server.post('/api/operations/devices/:deviceId/commands', async (request, reply) => {
    const user = requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const { deviceId } = ParamsSchema.parse(request.params);
    const body = CommandSchema.parse(request.body);
    reply.header('Cache-Control', 'no-store');
    return issueOperationsDeviceCommand({ deviceId, ...body, operator: user.username });
  });

  server.post('/api/operations/devices/:deviceId/disconnect', async (request, reply) => {
    const user = requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const { deviceId } = ParamsSchema.parse(request.params);
    const body = DisconnectSchema.parse(request.body);
    reply.header('Cache-Control', 'no-store');
    return requestOperationsDeviceDisconnect({ deviceId, ...body, operator: user.username });
  });
}
