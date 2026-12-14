import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const dir = await mkdtemp(join(tmpdir(), 'dongxin-voice-diagnostics-'));
process.env.DONGXIN_DATA_DIR = dir;
after(async () => { await rm(dir, { recursive: true, force: true }); });

const {
  appendDeviceVoiceDiagnostic,
  DeviceVoiceDiagnosticDataSchema,
  listDeviceVoiceDiagnostics,
  pruneDeviceVoiceDiagnostics,
} = await import('./deviceVoiceDiagnostics.repository.js');

test('diagnostic payload accepts bounded transport metrics but rejects audio and credentials', () => {
  const payload = {
    stage: 'HTTP_OPEN_FAILED', reason: 'ESP_ERR_HTTP_CONNECT', wakeSequence: 3,
    errorCode: 0x7007, tlsError: -1, mbedtlsError: -2, socketError: 111,
    freeHeapBytes: 41000, largestHeapBlockBytes: 16000,
    voicePeak: 900, voiceThreshold: 350, wifiConnected: true, uptimeMs: 12345,
    droppedDiagnostics: 0,
  };
  assert.equal(DeviceVoiceDiagnosticDataSchema.parse(payload).wakeSequence, 3);
  assert.throws(() => DeviceVoiceDiagnosticDataSchema.parse({ ...payload, audioBase64: 'secret' }));
  assert.throws(() => DeviceVoiceDiagnosticDataSchema.parse({ ...payload, reason: 'A'.repeat(33) }));
});

test('playback events accept precise turn correlation and bounded playback metrics', () => {
  const testSessionId = '11111111-1111-4111-8111-111111111111';
  const payload = { stage: 'PLAYBACK_FAILED', turnId: 'turn-1', sessionId: 'conversation-1', testSessionId,
    volumePercent: 80, durationMs: 321, audioBytes: 16000, reason: 'I2S_FAILED' };
  assert.equal(DeviceVoiceDiagnosticDataSchema.parse(payload).turnId, 'turn-1');
  assert.equal(DeviceVoiceDiagnosticDataSchema.parse(payload).testSessionId, testSessionId);
  assert.throws(() => DeviceVoiceDiagnosticDataSchema.parse({ ...payload, testSessionId: 'not-a-uuid' }));
  assert.throws(() => DeviceVoiceDiagnosticDataSchema.parse({ ...payload, volumePercent: 101 }));
  assert.throws(() => DeviceVoiceDiagnosticDataSchema.parse({ ...payload, durationMs: -1 }));
  assert.equal(DeviceVoiceDiagnosticDataSchema.parse({ stage: 'REPLY_AUDIO_DOWNLOADED', turnId: 'turn-1' }).stage, 'REPLY_AUDIO_DOWNLOADED');
  assert.equal(DeviceVoiceDiagnosticDataSchema.parse({ stage: 'PLAYBACK_FETCH_STARTED', testSessionId }).stage, 'PLAYBACK_FETCH_STARTED');
});

test('companion and capture-level diagnostics are accepted without audio payloads', () => {
  for (const stage of ['IDLE_PROMPT_REQUESTED', 'IDLE_PROMPT_PLAYED', 'IDLE_PROMPT_SKIPPED', 'IDLE_PROMPT_FAILED']) {
    assert.equal(DeviceVoiceDiagnosticDataSchema.parse({ stage, turnId: 'turn-1', sessionId: 'conversation-1' }).stage, stage);
  }
  assert.equal(DeviceVoiceDiagnosticDataSchema.parse({ stage: 'CAPTURE_IDLE_LEVEL', voicePeak: 320, voiceThreshold: 350 }).stage,
    'CAPTURE_IDLE_LEVEL');
  assert.throws(() => DeviceVoiceDiagnosticDataSchema.parse({ stage: 'IDLE_PROMPT_PLAYED', audioBase64: 'secret' }));
});

test('device diagnostics persist and filter by device/time', async () => {
  const testSessionId = '22222222-2222-4222-8222-222222222222';
  const first = await appendDeviceVoiceDiagnostic('DX-001', { stage: 'CI_WAKE_RX', wakeSequence: 1, testSessionId });
  await appendDeviceVoiceDiagnostic('DX-002', { stage: 'CI_WAKE_RX', wakeSequence: 2 });
  const second = await appendDeviceVoiceDiagnostic('DX-001', { stage: 'CLOUD_UPLOAD_RECEIVED' });
  const records = await listDeviceVoiceDiagnostics('DX-001', new Date(Date.now() - 60_000).toISOString(), 10);
  assert.deepEqual(records.map((item) => item.id), [second.id, first.id]);
  assert.equal(records[1]?.testSessionId, testSessionId);
  assert.equal((await listDeviceVoiceDiagnostics('DX-001', new Date(Date.now() + 60_000).toISOString(), 10)).length, 0);
});

test('retention discards expired diagnostics without altering newer records', () => {
  const now = Date.now();
  const base = { id: '00000000-0000-4000-8000-000000000001', deviceId: 'DX-001', stage: 'CI_WAKE_RX' as const };
  const records = [
    { ...base, createdAt: new Date(now - 8 * 86_400_000).toISOString() },
    { ...base, id: '00000000-0000-4000-8000-000000000002', createdAt: new Date(now).toISOString() },
  ];
  assert.deepEqual(pruneDeviceVoiceDiagnostics(records, now).map((item) => item.id), [records[1].id]);
});

test('periodic UART summaries retain hourly counters without hiding older failures', () => {
  const now = Date.parse('2026-11-15T12:30:00.000Z');
  const records = Array.from({ length: 120 }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    deviceId: 'DX-001',
    stage: 'UART_SUMMARY' as const,
    createdAt: new Date(now - (120 - index) * 60_000).toISOString(),
  }));
  const failure = {
    ...records[0], id: '00000000-0000-4000-8000-000000000121',
    stage: 'HTTP_OPEN_FAILED' as const,
    createdAt: new Date(now - 2 * 60 * 60_000).toISOString(),
  };
  const otherDevice = {
    ...records[119], id: '00000000-0000-4000-8000-000000000122', deviceId: 'DX-002',
  };
  assert.deepEqual(
    pruneDeviceVoiceDiagnostics([...records, failure, otherDevice], now).map((item) => item.id),
    [failure.id, records[29].id, records[89].id, records[119].id, otherDevice.id],
  );
});

test('timeline query gives failure events priority over hourly summaries', async () => {
  const failure = await appendDeviceVoiceDiagnostic('DX-PRIORITY', { stage: 'HTTP_OPEN_FAILED' });
  for (let index = 0; index < 4; index++) {
    await appendDeviceVoiceDiagnostic('DX-PRIORITY', { stage: 'UART_SUMMARY', uartBytes: index });
  }
  const records = await listDeviceVoiceDiagnostics('DX-PRIORITY', new Date(Date.now() - 60_000).toISOString(), 1);
  assert.deepEqual(records.map((record) => record.id), [failure.id]);
});
