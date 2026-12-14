import type { FastifyInstance } from 'fastify';
import type { VoicePipelineResponse, VoiceTestSession } from '@dongxin/shared';
import { VoiceTestSettingsSchema } from '@dongxin/shared';
import { z } from 'zod';
import { ApiError } from '../http/apiError.js';
import { isOperationalDevice } from '../runtime/operationsDeviceVisibility.js';
import { listDeviceProfiles } from '../repositories/system.repository.js';
import { getDevice } from '../services/deviceRegistry.service.js';
import { appendLog } from '../services/log.service.js';
import { requireOperationsRole } from '../services/operationsAuth.service.js';
import {
  getVoiceTestSession,
  getVoiceTestSessions,
  startVoiceTest,
  stopVoiceTest,
} from '../services/voiceTest.service.js';

const DeviceIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const SessionParamsSchema = z.object({ id: z.string().uuid() });
const SessionQuerySchema = z.object({ deviceId: DeviceIdSchema.optional() }).strict();
const StartSchema = z.object({
  deviceId: DeviceIdSchema,
  mode: z.enum(['FULL_PIPELINE', 'ASR_ONLY', 'CI_WAKE_ONLINE_FALLBACK']).default('FULL_PIPELINE'),
  continuous: z.boolean().default(true),
  settings: VoiceTestSettingsSchema.optional(),
  asrDatasetId: z.string().uuid().optional(),
  expectedText: z.string().trim().min(1).max(500).optional(),
  allowDeviceControl: z.boolean().default(false),
  operatorConfirmedOnsite: z.literal(true).optional(),
}).strict().superRefine((body, context) => {
  if (body.allowDeviceControl && body.operatorConfirmedOnsite !== true) {
    context.addIssue({
      code: 'custom', path: ['operatorConfirmedOnsite'],
      message: 'Onsite confirmation is required when device control is enabled',
    });
  }
});

export async function registerOperationsVoiceTestRoutes(server: FastifyInstance): Promise<void> {
  server.get('/api/operations/voice-tests', async (request, reply) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN', 'EDITOR', 'REVIEWER']);
    const { deviceId } = SessionQuerySchema.parse(request.query);
    reply.header('Cache-Control', 'no-store');
    if (deviceId) {
      await requireOperationalDevice(deviceId);
      return getVoiceTestSessions(deviceId);
    }
    const visibleIds = new Set((await listDeviceProfiles()).filter(isOperationalDevice).map((device) => device.id));
    return (await getVoiceTestSessions()).filter((session) => visibleIds.has(session.deviceId));
  });

  server.get('/api/operations/voice-tests/:id', async (request, reply) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN', 'EDITOR', 'REVIEWER']);
    const { id } = SessionParamsSchema.parse(request.params);
    const session = await getVoiceTestSession(id);
    await requireOperationalDevice(session.deviceId);
    reply.header('Cache-Control', 'no-store');
    return session;
  });

  server.get('/api/operations/voice-tests/:id/export', async (request, reply) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN', 'EDITOR', 'REVIEWER']);
    const { id } = SessionParamsSchema.parse(request.params);
    const session = await getVoiceTestSession(id);
    await requireOperationalDevice(session.deviceId);
    return reply
      .header('Cache-Control', 'no-store')
      .header('Content-Disposition', `attachment; filename="voice-test-${id}.csv"`)
      .type('text/csv; charset=utf-8')
      .send(exportSessionCsv(session));
  });

  server.post('/api/operations/voice-tests', async (request, reply) => {
    const actor = requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const body = StartSchema.parse(request.body);
    await requireOperationalDevice(body.deviceId);
    await appendLog({
      type: 'AI', summary: 'Operations device voice test requested',
      payload: {
        actor: actor.username, deviceId: body.deviceId, mode: body.mode,
        continuous: body.continuous, allowDeviceControl: body.allowDeviceControl,
      },
    });
    const { operatorConfirmedOnsite: _confirmation, ...testInput } = body;
    const session = await startVoiceTest(testInput);
    reply.header('Cache-Control', 'no-store');
    return session;
  });

  server.post('/api/operations/voice-tests/:id/stop', async (request, reply) => {
    const actor = requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const { id } = SessionParamsSchema.parse(request.params);
    const session = await getVoiceTestSession(id);
    await requireOperationalDevice(session.deviceId);
    await appendLog({
      type: 'AI', summary: 'Operations device voice test stop requested',
      payload: { actor: actor.username, deviceId: session.deviceId, sessionId: id },
    });
    const stopped = await stopVoiceTest(id);
    reply.header('Cache-Control', 'no-store');
    return stopped;
  });
}

async function requireOperationalDevice(deviceId: string): Promise<void> {
  const device = await getDevice(deviceId);
  if (!isOperationalDevice(device)) {
    throw new ApiError(404, 'VOICE_TEST_DEVICE_NOT_FOUND', 'Device is not available for cloud voice testing');
  }
}

function exportSessionCsv(session: VoiceTestSession): string {
  const columns = [
    'session_id', 'device_id', 'mode', 'allow_device_control', 'session_status',
    'requested_at', 'turn_id', 'turn_at', 'recording_ms', 'transcript', 'reply_text',
    'route', 'result_type', 'intent', 'safety_decision', 'latency_ms',
    'asr_latency_ms', 'llm_latency_ms', 'tts_latency_ms', 'cost_cny', 'command_status',
  ];
  const row = (turnId: string, turnAt: string, durationMs: number | '', result: VoicePipelineResponse | null) => [
    session.id, session.deviceId, session.mode, session.allowDeviceControl,
    session.status, session.requestedAt, turnId, turnAt, durationMs,
    result?.transcript ?? '', result?.replyText ?? '', result?.route ?? '',
    result?.aiResult.resultType ?? '', result?.aiResult.intent ?? '',
    result?.safetyResult.decision ?? '', result?.totalLatencyMs ?? '',
    ...(['ASR', 'LLM', 'TTS'] as const).map((key) => {
      const stage = result?.stages?.find((item) => item.key === key);
      return stage && stage.status !== 'SKIPPED' ? stage.latencyMs : '';
    }),
    result?.cost.totalCny ?? '', result?.commandRecord?.status ?? '',
  ];
  const rows = session.turns.length > 0
    ? session.turns.map((turn) => row(turn.id, turn.at, turn.durationMs, turn.result))
    : [row('', '', '', session.result)];
  return '\uFEFF' + [columns, ...rows].map((fields) => fields.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

function csvCell(value: string | number | boolean): string {
  const raw = String(value);
  const text = /^[\s\u0000-\u001f]*[=+@-]/u.test(raw) ? `'${raw}` : raw;
  return `"${text.replaceAll('"', '""')}"`;
}
