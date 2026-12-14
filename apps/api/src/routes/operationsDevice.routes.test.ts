import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import Fastify from 'fastify';
import { VoiceReplyStyleSchema } from '@dongxin/shared';
import { ApiError } from '../http/apiError.js';

let deviceReads = 0;
let usageCalls: unknown[] = [];
let historyCalls: unknown[] = [];
let commandCalls: unknown[] = [];
let disconnectCalls: unknown[] = [];
let timelineCalls: unknown[] = [];
let playbackCalls: unknown[] = [];
let playbackStops: string[] = [];
let voiceTestActive = false;
let deviceVolume = 20;
let preference = { deviceId: 'DX-001', ttsVoice: null as string | null, replyStyle: 'NATURAL', memoryEnabled: true,
  topics: [{ topic: '天文与太空', updatedAt: new Date().toISOString() }] };
const replace = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports });

replace('../services/operationsAuth.service.js', {
  requireOperationsRole: (authorization: string | undefined, roles: string[]) => {
    const role = authorization === 'admin' ? 'ADMIN' : 'REVIEWER';
    if (!authorization || !roles.includes(role)) throw new ApiError(403, 'FORBIDDEN', 'Forbidden');
    return { username: 'operator', role };
  },
});
replace('../services/deviceRegistry.service.js', {
  getDevice: async () => { deviceReads++; return { id: 'DX-001' }; },
});
replace('../services/provider.service.js', {
  getDefaultProviderForService: async () => ({
    id: 'tts', model: 'cosyvoice-v3-flash', serviceType: 'TTS',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    baseUrl: 'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
  }),
});
replace('../services/voiceModuleTest.service.js', {
  testTts: async (input: Record<string, unknown>) => {
    playbackCalls.push(input);
    return { id: '123e4567-e89b-42d3-a456-426614174000', deviceId: input.deviceId, status: 'COMMAND_SENT' };
  },
  getAudioTest: (testId: string) => ({ id: testId, deviceId: 'DX-001', status: 'COMPLETED' }),
  stopAudioTest: async (testId: string) => { playbackStops.push(testId); return { id: testId, deviceId: 'DX-001', status: 'CANCELLED' }; },
});
replace('../services/voiceTest.service.js', {
  getVoiceTestSessions: async () => voiceTestActive ? [{ status: 'RECORDING' }] : [],
});
replace('../runtime/operationsDeviceVisibility.js', {
  OPERATIONAL_PILOT_ID_PATTERN: '^DX-PILOT-[A-Z0-9]+$',
  DEVELOPMENT_MODEL_PATTERN: '(SIMULATOR|SUPERMINI|LICHUANG|DEVKIT)',
  CLOUD_SIMULATOR_ID: 'DX-SIM-CLOUD-001',
  isInspectableCloudSimulator: () => false,
  isOperationalDevice: () => true,
});
replace('../repositories/deviceVolume.repository.js', {
  DeviceVolumeSchema: (await import('zod')).z.number().int().min(5).max(80),
  getDeviceVolume: async () => deviceVolume,
  saveDeviceVolume: async (_deviceId: string, value: number) => { deviceVolume = value; return value; },
});
replace('../repositories/deviceVoicePersonalization.repository.js', {
  ReplyStyleSchema: VoiceReplyStyleSchema,
  getDeviceVoicePersonalization: async () => preference,
  patchDeviceVoicePersonalization: async (_deviceId: string, patch: Record<string, unknown>) => {
    preference = { ...preference, ...patch } as typeof preference;
    return preference;
  },
  activeVoiceInterestTopics: () => preference.memoryEnabled ? preference.topics.map((item) => item.topic) : [],
  clearDeviceVoiceMemory: async () => { preference = { ...preference, topics: [] }; return { deviceId: 'DX-001', memoryEnabled: preference.memoryEnabled, topics: [] }; },
});
replace('../repositories/productionVoiceHistory.repository.js', {
  summarizeProductionVoiceUsage: async (...args: unknown[]) => { usageCalls.push(args); return {}; },
  pageProductionVoiceHistory: async (query: unknown) => {
    historyCalls.push(query);
    return {
      items: [{
        id: '269d9a5e-4576-4a32-a897-928ad0f6bd3f',
        sessionId: 'live-session-1', deviceId: 'DX-001', inputSource: 'DEVICE_AUDIO',
        inputText: 'How is the weather?', replyText: 'I cannot check live weather.',
        route: 'LLM', result: 'COMPLETED', intent: null, safetyDecision: 'NO_ACTION',
        commandStatus: null, latencyMs: 2458, stageLatencies: { ASR: 510, LLM: 625, TTS: 1312 },
        costCny: 0.0076, costBreakdown: { asrCny: 0.0006, llmCny: 0.002, ttsCny: 0.005 },
        stageRequests: { ASR: true, LLM: true, TTS: true }, error: null,
        createdAt: '2026-11-15T15:13:56.000Z',
      }],
      page: 2, pageSize: 10, total: 1,
    };
  },
});
replace('../services/deviceVoiceDiagnostics.service.js', {
  getOperationsDeviceVoiceTimeline: async (...args: unknown[]) => { timelineCalls.push(args); return { diagnostics: [], serverTurns: [] }; },
});
replace('../services/operationsDevice.service.js', {
  OPERATIONS_COMMAND_INTENTS: [
    'LIGHT_ON', 'LIGHT_OFF', 'VENTILATION_ON', 'VENTILATION_OFF',
    'FAN_ON', 'FAN_OFF', 'SWING_ON', 'SWING_OFF',
    'HEAT_WEAK_ON', 'HEAT_STRONG_ON', 'HEAT_WEAK_OFF', 'HEAT_STRONG_OFF',
    'DRY_ON', 'DRY_OFF', 'STANDBY', 'SET_TIMER',
  ],
  getOperationsDeviceDiagnostics: async (deviceId: string) => ({ deviceId }),
  issueOperationsDeviceCommand: async (input: unknown) => { commandCalls.push(input); return { published: true }; },
  requestOperationsDeviceDisconnect: async (input: unknown) => { disconnectCalls.push(input); return { requested: true }; },
});
const { registerOperationsDeviceRoutes } = await import('./operationsDevice.routes.js');

test('device playback test is admin-only, bounded, and does not impersonate another device', async () => {
  const server = Fastify();
  await server.register(registerOperationsDeviceRoutes);
  try {
    const url = '/api/operations/devices/DX-001/tts-playback-test';
    playbackCalls = [];
    const payload = { text: 'Hello', volumePercent: 80, voice: 'longxiaochun_v3' };
    const denied = await server.inject({ method: 'POST', url, headers: { authorization: 'reviewer' }, payload });
    assert.equal(denied.statusCode, 403);
    for (const invalid of [
      { ...payload, volumePercent: 81 },
      { ...payload, text: 'x'.repeat(101) },
      { ...payload, voice: 'unknown_voice' },
      { ...payload, target: 'BROWSER' },
    ]) {
      const rejected = await server.inject({ method: 'POST', url, headers: { authorization: 'admin' }, payload: invalid });
      assert.notEqual(rejected.statusCode, 200, JSON.stringify(invalid));
    }
    voiceTestActive = true;
    const busy = await server.inject({ method: 'POST', url, headers: { authorization: 'admin' }, payload });
    assert.equal(busy.statusCode, 409);
    voiceTestActive = false;
    const allowed = await server.inject({ method: 'POST', url, headers: { authorization: 'admin' }, payload });
    assert.equal(allowed.statusCode, 200, allowed.body);
    assert.equal(allowed.json().status, 'COMMAND_SENT');
    assert.deepEqual(playbackCalls, [{ ...payload, deviceId: 'DX-001', target: 'DEVICE', listenAfterPlayback: false }]);
    const testId = allowed.json().id;
    const polled = await server.inject({ method: 'GET', url: `${url}/${testId}`, headers: { authorization: 'admin' } });
    assert.equal(polled.statusCode, 200, polled.body);
    assert.equal(polled.json().status, 'COMPLETED');
    const wrongDevice = await server.inject({ method: 'GET', url: `/api/operations/devices/DX-002/tts-playback-test/${testId}`, headers: { authorization: 'admin' } });
    assert.equal(wrongDevice.statusCode, 404);
    const deniedPoll = await server.inject({ method: 'GET', url: `${url}/${testId}`, headers: { authorization: 'reviewer' } });
    assert.equal(deniedPoll.statusCode, 403);
    playbackStops = [];
    const deniedStop = await server.inject({ method: 'POST', url: `${url}/${testId}/stop`, headers: { authorization: 'reviewer' } });
    assert.equal(deniedStop.statusCode, 403);
    const wrongStop = await server.inject({ method: 'POST', url: `/api/operations/devices/DX-002/tts-playback-test/${testId}/stop`, headers: { authorization: 'admin' } });
    assert.equal(wrongStop.statusCode, 404);
    const stopped = await server.inject({ method: 'POST', url: `${url}/${testId}/stop`, headers: { authorization: 'admin' } });
    assert.equal(stopped.statusCode, 200, stopped.body);
    assert.equal(stopped.json().status, 'CANCELLED');
    assert.deepEqual(playbackStops, [testId]);
  } finally { voiceTestActive = false; await server.close(); }
});

test('device voice timeline requires administrator and bounded query', async () => {
  const server = Fastify();
  await server.register(registerOperationsDeviceRoutes);
  try {
    timelineCalls = [];
    const endpoint = '/api/operations/devices/DX-001/voice-timeline';
    const denied = await server.inject({ method: 'GET', url: endpoint, headers: { authorization: 'reviewer' } });
    assert.equal(denied.statusCode, 403);
    for (const query of ['limit=101', 'limit=0', 'since=not-a-date']) {
      const response = await server.inject({ method: 'GET', url: `${endpoint}?${query}`, headers: { authorization: 'admin' } });
      assert.notEqual(response.statusCode, 200);
    }
    const since = '2026-11-15T00:00:00.000Z';
    const allowed = await server.inject({ method: 'GET', url: `${endpoint}?since=${encodeURIComponent(since)}&limit=25`, headers: { authorization: 'admin' } });
    assert.equal(allowed.statusCode, 200, allowed.body);
    assert.equal(allowed.headers['cache-control'], 'no-store');
    assert.deepEqual(timelineCalls, [['DX-001', since, 25]]);
  } finally { await server.close(); }
});

test('device detail voice history is administrator-only and scoped to real device turns', async () => {
  const server = Fastify();
  await server.register(registerOperationsDeviceRoutes);
  try {
    historyCalls = [];
    const endpoint = '/api/operations/devices/DX-001/voice-history';
    const denied = await server.inject({ method: 'GET', url: endpoint, headers: { authorization: 'reviewer' } });
    assert.equal(denied.statusCode, 403);
    for (const query of [
      'page=0', 'pageSize=101', 'result=UNKNOWN', 'from=not-a-date',
      'from=2026-11-16T00%3A00%3A00.000Z&to=2026-11-15T00%3A00%3A00.000Z',
    ]) {
      const invalid = await server.inject({ method: 'GET', url: `${endpoint}?${query}`, headers: { authorization: 'admin' } });
      assert.notEqual(invalid.statusCode, 200, query);
    }
    assert.equal(historyCalls.length, 0);
    const from = '2026-11-01T00:00:00.000Z';
    const to = '2026-11-16T00:00:00.000Z';
    const response = await server.inject({
      method: 'GET',
      url: `${endpoint}?page=2&pageSize=10&result=COMPLETED&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      headers: { authorization: 'admin' },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.deepEqual(historyCalls, [{ deviceId: 'DX-001', page: 2, pageSize: 10, result: 'COMPLETED', from, to }]);
    assert.equal(response.json().items[0].inputSource, 'DEVICE_AUDIO');
    assert.equal(response.json().items[0].inputText, 'How is the weather?');
    assert.equal(response.json().items[0].stageLatencies.TTS, 1312);
    assert.equal(response.json().items[0].costBreakdown.ttsCny, 0.005);
    assert.equal('audioBase64' in response.json().items[0], false);
  } finally { await server.close(); }
});

test('voice preferences support admin partial updates and memory can be cleared', async () => {
  const server = Fastify();
  await server.register(registerOperationsDeviceRoutes);
  try {
    deviceVolume = 20;
    preference = { deviceId: 'DX-001', ttsVoice: null, replyStyle: 'NATURAL', memoryEnabled: true,
      topics: [{ topic: '天文与太空', updatedAt: new Date().toISOString() }] };
    const base = '/api/operations/devices/DX-001';
    const denied = await server.inject({ method: 'PUT', url: `${base}/voice-preferences`, headers: { authorization: 'reviewer' }, payload: { volumePercent: 80 } });
    assert.equal(denied.statusCode, 403);
    const changed = await server.inject({ method: 'PUT', url: `${base}/voice-preferences`, headers: { authorization: 'admin' }, payload: { volumePercent: 80 } });
    assert.equal(changed.statusCode, 200, changed.body);
    assert.equal(changed.json().volumePercent, 80);
    assert.equal(changed.json().replyStyle, 'NATURAL');
    const style = await server.inject({ method: 'PUT', url: `${base}/voice-preferences`, headers: { authorization: 'admin' }, payload: { replyStyle: 'WARM' } });
    assert.equal(style.json().volumePercent, 80);
    assert.equal(style.json().replyStyle, 'WARM');
    const memory = await server.inject({ method: 'GET', url: `${base}/voice-memory`, headers: { authorization: 'admin' } });
    assert.equal(memory.json().topics[0].topic, '天文与太空');
    const cleared = await server.inject({ method: 'DELETE', url: `${base}/voice-memory`, headers: { authorization: 'admin' } });
    assert.deepEqual(cleared.json().topics, []);
    assert.equal((await server.inject({ method: 'GET', url: `${base}/voice-preferences`, headers: { authorization: 'admin' } })).json().volumePercent, 80);
  } finally { await server.close(); }
});

test('device diagnostics and usage require an administrator and valid scoped dates', async () => {
  const server = Fastify();
  await server.register(registerOperationsDeviceRoutes);
  try {
    deviceReads = 0;
    usageCalls = [];
    for (const endpoint of ['diagnostics', 'usage']) {
      const denied = await server.inject({ method: 'GET', url: `/api/operations/devices/DX-001/${endpoint}`, headers: { authorization: 'reviewer' } });
      assert.equal(denied.statusCode, 403);
    }
    const invalidDevice = await server.inject({ method: 'GET', url: '/api/operations/devices/DX.001/usage', headers: { authorization: 'admin' } });
    assert.notEqual(invalidDevice.statusCode, 200);
    for (const query of ['from=invalid', 'from=2024-02-01&to=2024-01-01', 'from=2024-01-01&to=2025-12-31', 'to=2999-01-01']) {
      const invalid = await server.inject({ method: 'GET', url: `/api/operations/devices/DX-001/usage?${query}`, headers: { authorization: 'admin' } });
      assert.notEqual(invalid.statusCode, 200);
    }
    assert.equal(deviceReads, 0);
    assert.equal(usageCalls.length, 0);
    const allowed = await server.inject({ method: 'GET', url: '/api/operations/devices/DX-001/usage?from=2024-01-01&to=2024-01-31', headers: { authorization: 'admin' } });
    assert.equal(allowed.statusCode, 200, allowed.body);
    assert.equal(allowed.headers['cache-control'], 'no-store');
    assert.equal(deviceReads, 1);
    assert.deepEqual(usageCalls, [['DX-001', '2024-01-01', '2024-01-31']]);
  } finally { await server.close(); }
});

test('remote commands require administrator authority and an allowed intent', async () => {
  const server = Fastify();
  await server.register(registerOperationsDeviceRoutes);
  try {
    commandCalls = [];
    const url = '/api/operations/devices/DX-001/commands';
    const payload = { intent: 'LIGHT_ON', confirmDeviceId: 'DX-001', reason: 'Onsite device test', operatorConfirmedOnsite: true };
    const denied = await server.inject({ method: 'POST', url, headers: { authorization: 'reviewer' }, payload });
    assert.equal(denied.statusCode, 403);
    for (const body of [
      { ...payload, operatorConfirmedOnsite: false },
      { ...payload, intent: 'PURIFY_ON' },
      { ...payload, reason: '' },
      { ...payload, unexpected: true },
    ]) {
      const invalid = await server.inject({ method: 'POST', url, headers: { authorization: 'admin' }, payload: body });
      assert.notEqual(invalid.statusCode, 200);
    }
    assert.equal(commandCalls.length, 0);
    const allowed = await server.inject({ method: 'POST', url, headers: { authorization: 'admin' }, payload });
    assert.equal(allowed.statusCode, 200, allowed.body);
    assert.equal(allowed.headers['cache-control'], 'no-store');
    assert.deepEqual(commandCalls, [{ deviceId: 'DX-001', ...payload, operator: 'operator' }]);
  } finally { await server.close(); }
});

test('admin quick command needs only an intent; timer slots are strictly validated', async () => {
  const server = Fastify();
  await server.register(registerOperationsDeviceRoutes);
  try {
    commandCalls = [];
    const url = '/api/operations/devices/DX-001/commands';
    const headers = { authorization: 'admin' };
    const allowed = await server.inject({ method: 'POST', url, headers, payload: { intent: 'FAN_ON' } });
    assert.equal(allowed.statusCode, 200, allowed.body);
    assert.deepEqual(commandCalls, [{ deviceId: 'DX-001', intent: 'FAN_ON', operator: 'operator' }]);

    for (const payload of [
      { intent: 'FAN_ON', slots: { durationMinutes: 20 } },
      { intent: 'SET_TIMER' },
      { intent: 'SET_TIMER', slots: { durationMinutes: -1 } },
      { intent: 'SET_TIMER', slots: { durationMinutes: 0 } },
      { intent: 'SET_TIMER', slots: { durationMinutes: 121 } },
      { intent: 'SET_TIMER', slots: { durationMinutes: 1.5 } },
      { intent: 'SET_TIMER', slots: { durationMinutes: 30, extra: true } },
    ]) {
      const rejected = await server.inject({ method: 'POST', url, headers, payload });
      assert.notEqual(rejected.statusCode, 200, JSON.stringify(payload));
    }
    assert.equal(commandCalls.length, 1);
    const timer = await server.inject({ method: 'POST', url, headers, payload: { intent: 'SET_TIMER', slots: { durationMinutes: 1 } } });
    assert.equal(timer.statusCode, 200, timer.body);
    assert.deepEqual(commandCalls[1], {
      deviceId: 'DX-001', intent: 'SET_TIMER', slots: { durationMinutes: 1 }, operator: 'operator',
    });
  } finally { await server.close(); }
});

test('disconnect requires administrator, matching device ID and reason', async () => {
  const server = Fastify();
  await server.register(registerOperationsDeviceRoutes);
  try {
    disconnectCalls = [];
    const url = '/api/operations/devices/DX-001/disconnect';
    const payload = { confirmDeviceId: 'DX-001', reason: '现场排查连接' };
    assert.equal((await server.inject({ method: 'POST', url, headers: { authorization: 'reviewer' }, payload })).statusCode, 403);
    assert.notEqual((await server.inject({ method: 'POST', url, headers: { authorization: 'admin' }, payload: { ...payload, reason: '' } })).statusCode, 200);
    assert.deepEqual(disconnectCalls, []);
    const allowed = await server.inject({ method: 'POST', url, headers: { authorization: 'admin' }, payload });
    assert.equal(allowed.statusCode, 200, allowed.body);
    assert.equal(allowed.headers['cache-control'], 'no-store');
    assert.deepEqual(disconnectCalls, [{ deviceId: 'DX-001', ...payload, operator: 'operator' }]);
  } finally { await server.close(); }
});
