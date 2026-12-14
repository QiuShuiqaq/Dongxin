import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DeviceVoiceDiagnostic } from '../repositories/deviceVoiceDiagnostics.repository.js';
import { summarizeTurnPlayback } from './deviceVoiceDiagnostics.service.js';

function event(stage: DeviceVoiceDiagnostic['stage'], uptimeMs: number,
  overrides: Partial<DeviceVoiceDiagnostic> = {}): DeviceVoiceDiagnostic {
  return { id: '00000000-0000-4000-8000-000000000001', deviceId: 'DX-001',
    createdAt: new Date(Date.UTC(2026, 10, 15) + uptimeMs).toISOString(),
    turnId: 'turn-1', stage, uptimeMs, ...overrides };
}

test('server-ready, received reply and downloaded audio never assert device playback', () => {
  const status = summarizeTurnPlayback('turn-1', [event('CLOUD_RESPONSE_READY', 1),
    event('REPLY_RECEIVED', 2), event('REPLY_AUDIO_DOWNLOADED', 3)]);
  assert.equal(status.playback, 'NOT_REPORTED');
  assert.equal(status.audioDownloaded, true);
  assert.equal(status.playbackEvidence, null);
});

test('turn playback is correlated exactly and ordered by device monotonic time', () => {
  const status = summarizeTurnPlayback('turn-1', [
    event('PLAYBACK_FAILED', 100, { turnId: 'turn-2' }),
    event('PLAYBACK_COMPLETED', 1200, { volumePercent: 80 }),
    event('PLAYBACK_STARTED', 200),
  ]);
  assert.equal(status.playback, 'COMPLETED');
  assert.equal(status.playbackDurationMs, 1000);
  assert.equal(status.volumePercent, 80);
  assert.equal(summarizeTurnPlayback(undefined, [event('PLAYBACK_COMPLETED', 1)]).playback, 'NOT_REPORTED');
});

test('device playback errors remain visible after playback starts', () => {
  const status = summarizeTurnPlayback('turn-1', [event('PLAYBACK_STARTED', 100),
    event('PLAYBACK_FAILED', 200, { reason: 'ESP_ERR_TIMEOUT', durationMs: 100 })]);
  assert.equal(status.playback, 'FAILED');
  assert.equal(status.playbackError, 'ESP_ERR_TIMEOUT');
  assert.equal(status.playbackCompletedAt, null);
});
