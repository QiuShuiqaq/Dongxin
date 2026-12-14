import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { limitSetting } from '../runtime/limits.js';
import { readJsonFile, updateJsonFile } from '../storage.js';

const FILE_NAME = 'device-voice-diagnostics.json';

export const DeviceVoiceDiagnosticDataSchema = z.object({
  stage: z.enum([
    'UART_SUMMARY', 'CI_WAKE_RX', 'CI_WAKE_QUEUED', 'CI_WAKE_STARTED', 'CI_WAKE_SKIPPED',
    'CAPTURE_START', 'SPEECH_DETECTED', 'HTTP_OPEN_FAILED', 'UPLOAD_COMPLETE',
    'REPLY_RECEIVED', 'PLAYBACK_FETCH_STARTED', 'PLAYBACK_STARTED', 'PLAYBACK_COMPLETED', 'VOICE_FAILED', 'IDLE_TIMEOUT',
    'REPLY_AUDIO_DOWNLOADED', 'PLAYBACK_FAILED',
    'IDLE_PROMPT_REQUESTED', 'IDLE_PROMPT_PLAYED', 'IDLE_PROMPT_SKIPPED', 'IDLE_PROMPT_FAILED', 'CAPTURE_IDLE_LEVEL',
    'CLOUD_UPLOAD_RECEIVED', 'CLOUD_RESPONSE_READY', 'CLOUD_PROCESSING_FAILED',
  ]),
  reason: z.string().regex(/^[A-Z0-9_:-]{1,32}$/).optional(),
  wakeSequence: z.number().int().nonnegative().max(0xffffffff).optional(),
  turnId: z.string().min(1).max(128).optional(),
  sessionId: z.string().min(1).max(256).optional(),
  testSessionId: z.string().uuid().optional(),
  volumePercent: z.number().int().min(0).max(100).optional(),
  durationMs: z.number().int().nonnegative().max(3_600_000).optional(),
  audioBytes: z.number().int().nonnegative().max(0xffffffff).optional(),
  uartBytes: z.number().int().nonnegative().max(0xffffffff).optional(),
  validFrames: z.number().int().nonnegative().max(0xffffffff).optional(),
  rejectedFrames: z.number().int().nonnegative().max(0xffffffff).optional(),
  ciWakeFrames: z.number().int().nonnegative().max(0xffffffff).optional(),
  droppedDiagnostics: z.number().int().nonnegative().max(0xffffffff).optional(),
  freeHeapBytes: z.number().int().nonnegative().max(0xffffffff).optional(),
  uptimeMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  errorCode: z.number().int().min(-0x7fffffff).max(0x7fffffff).optional(),
  tlsError: z.number().int().min(-0x7fffffff).max(0x7fffffff).optional(),
  mbedtlsError: z.number().int().min(-0x7fffffff).max(0x7fffffff).optional(),
  socketError: z.number().int().min(-0x7fffffff).max(0x7fffffff).optional(),
  largestHeapBlockBytes: z.number().int().nonnegative().max(0xffffffff).optional(),
  voicePeak: z.number().int().nonnegative().max(0xffff).optional(),
  voiceThreshold: z.number().int().nonnegative().max(0xffff).optional(),
  wifiConnected: z.boolean().optional(),
}).strict();

export const DeviceVoiceDiagnosticSchema = DeviceVoiceDiagnosticDataSchema.extend({
  id: z.string().uuid(),
  deviceId: z.string().min(1).max(128),
  createdAt: z.string().datetime({ offset: true }),
});

export type DeviceVoiceDiagnosticData = z.infer<typeof DeviceVoiceDiagnosticDataSchema>;
export type DeviceVoiceDiagnostic = z.infer<typeof DeviceVoiceDiagnosticSchema>;

export function pruneDeviceVoiceDiagnostics(source: DeviceVoiceDiagnostic[], now: number): DeviceVoiceDiagnostic[] {
  const days = limitSetting('VOICE_DIAGNOSTIC_RETENTION_DAYS', 7, 1, 30);
  const max = limitSetting('VOICE_DIAGNOSTIC_MAX_RECORDS', 4000, 100, 20000);
  const cutoff = now - days * 86_400_000;
  const recent = source.filter((record) => {
    const time = Date.parse(record.createdAt);
    return Number.isFinite(time) && time >= cutoff && time <= now + 60_000;
  }).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const latestSummaries = new Set<string>();
  return recent.reverse().filter((record) => {
    if (record.stage !== 'UART_SUMMARY') return true;
    const hourlyKey = `${record.deviceId}:${record.createdAt.slice(0, 13)}`;
    if (latestSummaries.has(hourlyKey)) return false;
    latestSummaries.add(hourlyKey);
    return true;
  }).reverse().slice(-max);
}

export async function appendDeviceVoiceDiagnostic(deviceId: string, data: DeviceVoiceDiagnosticData): Promise<DeviceVoiceDiagnostic> {
  const record = DeviceVoiceDiagnosticSchema.parse({
    ...DeviceVoiceDiagnosticDataSchema.parse(data),
    id: randomUUID(), deviceId, createdAt: new Date().toISOString(),
  });
  return updateJsonFile<DeviceVoiceDiagnostic[], DeviceVoiceDiagnostic>(FILE_NAME, [], (source) => ({
    value: pruneDeviceVoiceDiagnostics(z.array(DeviceVoiceDiagnosticSchema).parse([...source, record]), Date.now()),
    result: record,
  }));
}

export async function listDeviceVoiceDiagnostics(deviceId: string, since: string, limit: number): Promise<DeviceVoiceDiagnostic[]> {
  const source = z.array(DeviceVoiceDiagnosticSchema).parse(await readJsonFile<DeviceVoiceDiagnostic[]>(FILE_NAME, []));
  const records = pruneDeviceVoiceDiagnostics(source, Date.now())
    .filter((record) => record.deviceId === deviceId && record.createdAt >= since)
    .reverse();
  const events = records.filter((record) => record.stage !== 'UART_SUMMARY').slice(0, limit);
  const summaries = records.filter((record) => record.stage === 'UART_SUMMARY')
    .slice(0, Math.min(24, limit - events.length));
  return [...events, ...summaries].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
