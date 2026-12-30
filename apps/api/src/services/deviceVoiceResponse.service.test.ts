import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { VoicePipelineResponse } from '@dongxin/shared';
import { toDeviceVoiceResponse } from './deviceVoiceResponse.service.js';

test('C3 reply stays below its 16 KiB buffer even with long RAG and diagnostic stages', () => {
  const result = {
    sessionId: '7c851a55-610c-4eab-8ed1-226758730554',
    conversationId: '2383f139-b6a8-4220-9c10-6a60160f0219',
    transcript: 'conversation input '.repeat(1000),
    replyText: 'long model answer '.repeat(1000),
    route: 'LLM',
    stages: [{ detail: { hits: Array.from({ length: 20 }, () => ({ snippet: 'knowledge '.repeat(1000) })) } }],
    aiResult: { resultType: 'CHAT', intent: null },
    safetyResult: { decision: 'NO_ACTION', reason: 'safety reason '.repeat(1000) },
    ttsAudioPath: '/api/device/v1/voice-replies/7c851a55-610c-4eab-8ed1-226758730554/pcm',
    ttsAudioBase64: 'A'.repeat(200_000),
  } as unknown as VoicePipelineResponse;

  const reply = toDeviceVoiceResponse(result, 80, 'DX-PILOT-001');
  assert.ok(Buffer.byteLength(JSON.stringify({ success: true, data: reply })) < 16 * 1024);
  assert.deepEqual(Object.keys(reply), [
    'sessionId', 'conversationId', 'transcript', 'replyText', 'route', 'aiResult',
    'safetyResult', 'ttsAudioPath', 'endSession', 'volumePercent', 'companionMode', 'allowIdleFollowup',
  ]);
  assert.deepEqual(reply.aiResult, { resultType: 'CHAT', intent: null });
  assert.deepEqual(reply.safetyResult, { decision: 'NO_ACTION', reason: result.safetyResult.reason.slice(0, 240) });
  assert.equal(reply.ttsAudioPath, result.ttsAudioPath);
  assert.equal(reply.conversationId, result.conversationId);
  assert.equal(reply.volumePercent, 80);
  assert.equal(reply.allowIdleFollowup, false);
  assert.equal(reply.endSession, false);
  assert.equal(result.stages[0]?.detail.hits instanceof Array, true);
  assert.equal(result.replyText.length > reply.replyText.length, true);
});

test('end-of-conversation decision uses full transcript before truncation', () => {
  const result = {
    sessionId: '7c851a55-610c-4eab-8ed1-226758730554',
    transcript: '再见',
    replyText: '好的，再见。',
    route: 'ONLINE_RULE',
    aiResult: { resultType: 'CHAT', intent: null },
    safetyResult: { decision: 'NO_ACTION', reason: '' },
    ttsAudioPath: null,
  } as VoicePipelineResponse;
  const reply = toDeviceVoiceResponse(result, 20, 'DX-PILOT-001');
  assert.equal(reply.endSession, true);
  assert.equal(reply.replyText, '好的，再见。');
  assert.equal(reply.ttsAudioPath, null);
});
