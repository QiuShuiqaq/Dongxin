import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import Fastify from 'fastify';
import { ApiError } from '../http/apiError.js';

const calls: Array<Record<string, unknown>> = [];
const optionsCalls: Array<Record<string, unknown>> = [];
let controlAllowed = false;
let ttsAvailable = true;
let testConversationId: string | undefined;
const completed: unknown[] = [];
const failed: unknown[] = [];
const replyPcm = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]);
const replace = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports });

replace('../services/deviceAccess.service.js', {
  getDeviceAccessConfig: async () => ({}), handleDeviceAccessEvent: async () => ({}),
  handleDeviceAccessVoiceTurn: async () => ({}), handleDeviceCommandResult: async () => ({}),
  handleDeviceHeartbeat: async () => ({}), handleDeviceStateReport: async () => ({}),
  pollDeviceAccessCommands: async () => ({}), registerDeviceAccess: async () => ({}),
});
replace('../services/voicePipeline.service.js', {
  runVoicePipeline: async (body: Record<string, unknown>, options: Record<string, unknown>) => {
    calls.push(body);
    optionsCalls.push(options);
    return {
      sessionId: 'a92a2234-8357-4052-abd2-ac8ae354996d',
      conversationId: 'dbcd7350-5d74-47af-9871-363d9a8f1000',
      transcript: 'test', replyText: 'test', route: 'LLM',
      stages: [{ detail: { hits: [{ snippet: 'knowledge '.repeat(3000) }] } }],
      aiResult: { resultType: 'CHAT', intent: null },
      safetyResult: { decision: 'NO_ACTION', reason: '' },
      ttsAudioPath: ttsAvailable ? '/api/device/v1/voice-replies/a92a2234-8357-4052-abd2-ac8ae354996d/pcm' : undefined,
    };
  },
});
replace('../services/voiceTest.service.js', {
  archiveVoiceTestPcm: async () => {},
  completeVoiceTest: async (...args: unknown[]) => {
    completed.push(args);
    testConversationId = (args[1] as { conversationId?: string }).conversationId;
  },
  failVoiceTest: async (...args: unknown[]) => { failed.push(args); },
  markVoiceTestProcessing: async () => ({ allowDeviceControl: controlAllowed, settings: {},
    result: testConversationId ? { conversationId: testConversationId } : null }),
});
replace('../services/deviceAudioAsset.service.js', {
  createDeviceVoiceReplyAsset: () => ({ path: '/fixture/reply' }),
  getDeviceVoiceReplyPcm: (_id: string, deviceId: string | undefined) => {
    if (deviceId !== 'DX-PILOT-001') throw new ApiError(403, 'VOICE_REPLY_FORBIDDEN', 'Forbidden');
    return replyPcm;
  },
});
replace('../services/companionConversation.service.js', {
  beginDeviceConversationSpeech: () => () => {},
  getDeviceCompanionStatus: () => ({ companionMode: 'STANDARD', allowIdleFollowup: false }),
  requestDeviceIdleFollowup: async () => ({ shouldSpeak: false, reason: 'NO_ACTIVE_SESSION' }),
});
replace('../repositories/deviceVolume.repository.js', { getDeviceVolume: async () => 80 });
replace('../services/conversation.service.js', { isConversationEnd: () => false });
replace('../runtime/voiceTestWork.js', { beginVoiceTestWork: () => ({ signal: undefined, dispose() {} }) });
replace('../runtime/requestReplay.js', { replayDeviceVoice: async (_request: unknown, action: () => Promise<unknown>) => action() });
replace('../services/devicePcm.service.js', {
  DEVICE_PCM_BODY_LIMIT: 768 * 1024,
  wrapDevicePcmAsWav: (pcm: Buffer) => pcm,
});

const { registerDeviceAccessRoutes } = await import('./deviceAccess.routes.js');

test('device reply PCM supports only aligned open-ended byte ranges after device authorization', async () => {
  const server = Fastify();
  await server.register(registerDeviceAccessRoutes);
  try {
    const url = '/api/device/v1/voice-replies/a92a2234-8357-4052-abd2-ac8ae354996d/pcm';
    const headers = { 'x-device-id': 'DX-PILOT-001' };
    const full = await server.inject({ method: 'GET', url, headers });
    assert.equal(full.statusCode, 200);
    assert.equal(full.headers['accept-ranges'], 'bytes');
    assert.equal(full.headers['content-length'], String(replyPcm.length));
    assert.equal(full.headers['content-range'], undefined);
    assert.deepEqual(full.rawPayload, replyPcm);

    for (const offset of [0, 2, 6]) {
      const resumed = await server.inject({ method: 'GET', url, headers: { ...headers, range: `bytes=${offset}-` } });
      assert.equal(resumed.statusCode, 206);
      assert.equal(resumed.headers['content-range'], `bytes ${offset}-${replyPcm.length - 1}/${replyPcm.length}`);
      assert.equal(resumed.headers['accept-ranges'], 'bytes');
      assert.equal(resumed.headers['content-length'], String(replyPcm.length - offset));
      assert.deepEqual(resumed.rawPayload, replyPcm.subarray(offset));
    }

    for (const range of ['bytes=1-', 'bytes=8-', 'bytes=-2', 'bytes=2-4',
      'bytes=0-,4-', 'bytes=00-', 'bytes=9007199254740992-']) {
      const rejected = await server.inject({ method: 'GET', url, headers: { ...headers, range } });
      assert.equal(rejected.statusCode, 416, range);
      assert.equal(rejected.headers['content-range'], `bytes */${replyPcm.length}`);
      assert.equal(rejected.json().error.code, 'AUDIO_RANGE_NOT_SATISFIABLE');
    }

    const forbidden = await server.inject({ method: 'GET', url, headers: { 'x-device-id': 'DX-OTHER', range: 'bytes=1-' } });
    assert.equal(forbidden.statusCode, 403);
    assert.equal(forbidden.headers['content-range'], undefined);
  } finally {
    await server.close();
  }
});

test('test-session PCM respects persisted control mode; ordinary device voice still controls', async () => {
  const server = Fastify();
  server.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
  await server.register(registerDeviceAccessRoutes);
  try {
    const url = '/api/device/v1/voice-pcm?deviceId=DX-PILOT-001&synthesizeSpeech=1';
    const payload = Buffer.alloc(4);
    const headers = { 'content-type': 'application/octet-stream', 'x-voice-test-session-id': 'a92a2234-8357-4052-abd2-ac8ae354996d' };
    calls.length = 0;
    optionsCalls.length = 0;
    testConversationId = undefined;
    controlAllowed = false;
    ttsAvailable = true;
    const observation = await server.inject({ method: 'POST', url, headers, payload });
    assert.equal(observation.statusCode, 200, observation.body);
    assert.equal(calls[0].applyToDevice, false);
    assert.equal(calls[0].conversationId, undefined);
    assert.equal(optionsCalls[0].conversationChannel, 'pipeline-test');
    assert.equal(optionsCalls[0].recordProductionHistory, false);
    assert.equal(observation.json().data.conversationId, 'dbcd7350-5d74-47af-9871-363d9a8f1000');
    assert.equal(observation.json().data.ttsAudioPath, '/api/device/v1/voice-replies/a92a2234-8357-4052-abd2-ac8ae354996d/pcm');
    assert.equal('stages' in observation.json().data, false);

    controlAllowed = true;
    const controlled = await server.inject({ method: 'POST', url, headers, payload });
    assert.equal(controlled.statusCode, 200, controlled.body);
    assert.equal(calls[1].applyToDevice, true);
    assert.equal(calls[1].conversationId, 'dbcd7350-5d74-47af-9871-363d9a8f1000');
    assert.equal(optionsCalls[1].conversationChannel, 'pipeline-test');

    const ordinary = await server.inject({ method: 'POST', url, headers: { 'content-type': 'application/octet-stream' }, payload });
    assert.equal(ordinary.statusCode, 200, ordinary.body);
    assert.equal(calls[2].applyToDevice, true);
    assert.equal(calls[2].conversationId, undefined);
    assert.equal(optionsCalls[2].conversationChannel, undefined);
    assert.equal(optionsCalls[2].recordProductionHistory, true);
  } finally { await server.close(); }
});

test('full-pipeline PCM fails when TTS audio is missing, while ASR-only PCM succeeds', async () => {
  const server = Fastify();
  server.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
  await server.register(registerDeviceAccessRoutes);
  try {
    const url = '/api/device/v1/voice-pcm?deviceId=DX-PILOT-001&synthesizeSpeech=1';
    const headers = {
      'content-type': 'application/octet-stream',
      'x-voice-test-session-id': 'a92a2234-8357-4052-abd2-ac8ae354996d',
    };
    const payload = Buffer.alloc(4);
    completed.length = 0;
    failed.length = 0;
    ttsAvailable = false;

    const fullPipeline = await server.inject({ method: 'POST', url, headers, payload });
    assert.equal(fullPipeline.statusCode, 502, fullPipeline.body);
    assert.equal(completed.length, 0);
    assert.equal(failed.length, 1);

    const asrOnly = await server.inject({ method: 'POST', url: `${url}&testMode=ASR_ONLY`, headers, payload });
    assert.equal(asrOnly.statusCode, 200, asrOnly.body);
    assert.equal(completed.length, 1);
    assert.equal(failed.length, 1);
  } finally {
    ttsAvailable = true;
    await server.close();
  }
});
