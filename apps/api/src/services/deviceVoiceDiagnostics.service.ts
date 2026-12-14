import {
  appendDeviceVoiceDiagnostic,
  DeviceVoiceDiagnosticDataSchema,
  listDeviceVoiceDiagnostics,
  type DeviceVoiceDiagnostic,
} from '../repositories/deviceVoiceDiagnostics.repository.js';
import { pageProductionVoiceHistory } from '../repositories/productionVoiceHistory.repository.js';
import { getDevice } from './deviceRegistry.service.js';

export async function recordCloudVoiceDiagnosticSafely(
  deviceId: string,
  stage: 'CLOUD_UPLOAD_RECEIVED' | 'CLOUD_RESPONSE_READY' | 'CLOUD_PROCESSING_FAILED',
  wakeSequence?: number,
  correlation: { turnId?: string; sessionId?: string } = {},
) {
  try {
    await appendDeviceVoiceDiagnostic(deviceId, { stage, ...correlation, ...(wakeSequence === undefined ? {} : { wakeSequence }) });
  } catch (error) {
    console.error('[device-voice-diagnostic] persistence failed', error instanceof Error ? error.name : 'UNKNOWN');
  }
}

export async function handleDeviceVoiceDiagnostic(input: Record<string, unknown>) {
  const { deviceId: rawDeviceId, ...payload } = input;
  const deviceId = String(rawDeviceId ?? '');
  await getDevice(deviceId);
  const data = DeviceVoiceDiagnosticDataSchema.parse(payload);
  return appendDeviceVoiceDiagnostic(deviceId, data);
}

export async function getOperationsDeviceVoiceTimeline(deviceId: string, since: string, limit: number) {
  await getDevice(deviceId);
  const [diagnostics, history] = await Promise.all([
    listDeviceVoiceDiagnostics(deviceId, since, limit),
    pageProductionVoiceHistory({ deviceId, from: since, page: 1, pageSize: limit }),
  ]);
  return {
    deviceId,
    diagnostics,
    serverTurns: history.items.map((record) => ({
      id: record.id,
      createdAt: record.createdAt,
      sessionId: record.sessionId,
      turnId: record.turnId ?? null,
      result: record.result,
      route: record.route,
      stages: record.stageRequests ?? null,
      latencyMs: record.latencyMs,
      queueLatencyMs: record.queueLatencyMs ?? null,
      stageLatencies: record.stageLatencies ?? null,
      ...summarizeTurnPlayback(record.turnId, diagnostics),
      inputText: record.inputText,
      replyText: record.replyText,
      error: record.error,
    })),
  };
}

// A server response or audio download is not evidence that I2S playback ran.
// Only events carrying the exact turn ID may update a turn's playback result.
export function summarizeTurnPlayback(turnId: string | undefined, diagnostics: DeviceVoiceDiagnostic[]) {
  const events = turnId ? diagnostics.filter((event) => event.turnId === turnId).sort((a, b) => {
    if (a.uptimeMs !== undefined && b.uptimeMs !== undefined && a.uptimeMs !== b.uptimeMs) {
      return a.uptimeMs - b.uptimeMs;
    }
    return a.createdAt.localeCompare(b.createdAt);
  }) : [];
  const playbackEvents = events.filter((event) =>
    ['PLAYBACK_STARTED', 'PLAYBACK_COMPLETED', 'PLAYBACK_FAILED', 'VOICE_FAILED'].includes(event.stage));
  const last = playbackEvents.at(-1);
  const started = playbackEvents.find((event) => event.stage === 'PLAYBACK_STARTED');
  const completed = [...playbackEvents].reverse().find((event) => event.stage === 'PLAYBACK_COMPLETED');
  const playback = !last ? 'NOT_REPORTED' as const
    : last.stage === 'PLAYBACK_COMPLETED' ? 'COMPLETED' as const
    : last.stage === 'PLAYBACK_STARTED' ? 'STARTED' as const : 'FAILED' as const;
  return {
    playback,
    playbackEvidence: last ? 'DEVICE_REPORTED' as const : null,
    audioDownloaded: events.some((event) => event.stage === 'REPLY_AUDIO_DOWNLOADED'),
    playbackError: playback === 'FAILED' ? last?.reason ?? (last?.errorCode === undefined ? 'VOICE_FAILED' : String(last.errorCode)) : null,
    playbackStartedAt: started?.createdAt ?? null,
    playbackCompletedAt: playback === 'COMPLETED' ? completed?.createdAt ?? null : null,
    playbackDurationMs: playback === 'COMPLETED' ? completed?.durationMs ?? (
      completed?.uptimeMs !== undefined && started?.uptimeMs !== undefined && completed.uptimeMs >= started.uptimeMs
        ? completed.uptimeMs - started.uptimeMs : null
    ) : null,
    volumePercent: [...events].reverse().find((event) => event.volumePercent !== undefined)?.volumePercent ?? null,
  };
}
