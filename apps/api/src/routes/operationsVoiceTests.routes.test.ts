import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import Fastify from 'fastify';
import { ApiError } from '../http/apiError.js';

const pilot = { id: 'DX-PILOT-001', model: 'LICHUANG-AUDIO-ESP32-C3', protocol: 'MQTT' };
const simulator = { id: 'DX-SIM-CLOUD-001', model: 'DX-CLOUD-SIMULATOR', protocol: 'MQTT' };
const sessionId = 'db35e5d1-8aa1-4a60-a58c-a19a8b8db1b8';
const sessions = [
  { id: sessionId, deviceId: pilot.id, mode: 'FULL_PIPELINE', allowDeviceControl: false, status: 'WAITING', turns: [], result: null, requestedAt: '2026-11-15T00:00:00.000Z' },
  { id: 'd1815065-0ab8-42e4-bc37-17cdd899bd4f', deviceId: simulator.id, mode: 'FULL_PIPELINE', allowDeviceControl: false, status: 'WAITING', turns: [], result: null, requestedAt: '2026-11-15T00:00:00.000Z' },
];
let starts: unknown[] = [];
let stops: string[] = [];
let audits: unknown[] = [];

const replace = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports });

replace('../services/operationsAuth.service.js', {
  requireOperationsRole: (authorization: string | undefined, roles: string[]) => {
    const role = authorization === 'admin' ? 'ADMIN' : 'REVIEWER';
    if (!authorization || !roles.includes(role)) throw new ApiError(403, 'FORBIDDEN', 'Forbidden');
    return { username: 'operator', role };
  },
});
replace('../repositories/system.repository.js', { listDeviceProfiles: async () => [pilot, simulator] });
replace('../services/deviceRegistry.service.js', {
  getDevice: async (id: string) => {
    const device = [pilot, simulator].find((item) => item.id === id);
    if (!device) throw new ApiError(404, 'DEVICE_NOT_FOUND', 'Not found');
    return device;
  },
});
replace('../services/log.service.js', {
  appendLog: async (input: unknown) => { audits.push(input); return input; },
});
replace('../services/voiceTest.service.js', {
  getVoiceTestSessions: async (deviceId?: string) => sessions.filter((item) => !deviceId || item.deviceId === deviceId),
  getVoiceTestSession: async (id: string) => {
    const session = sessions.find((item) => item.id === id);
    if (!session) throw new ApiError(404, 'VOICE_TEST_NOT_FOUND', 'Not found');
    return session;
  },
  startVoiceTest: async (body: Record<string, unknown>) => {
    starts.push(body);
    return { ...sessions[0], ...body };
  },
  stopVoiceTest: async (id: string) => { stops.push(id); return { ...sessions[0], status: 'STOPPING' }; },
});
const { registerOperationsVoiceTestRoutes } = await import('./operationsVoiceTests.routes.js');

test('cloud voice test defaults to no device control; explicit control requires onsite confirmation', async () => {
  const server = Fastify();
  await server.register(registerOperationsVoiceTestRoutes);
  try {
    starts = [];
    audits = [];
    const url = '/api/operations/voice-tests';
    const readonly = await server.inject({ method: 'POST', url, headers: { authorization: 'admin' }, payload: { deviceId: pilot.id } });
    assert.equal(readonly.statusCode, 200, readonly.body);
    assert.equal(readonly.json().allowDeviceControl, false);
    assert.equal((starts[0] as { allowDeviceControl: boolean }).allowDeviceControl, false);
    assert.equal((audits[0] as { payload: { allowDeviceControl: boolean } }).payload.allowDeviceControl, false);

    const noConfirmation = await server.inject({ method: 'POST', url, headers: { authorization: 'admin' }, payload: { deviceId: pilot.id, allowDeviceControl: true } });
    assert.notEqual(noConfirmation.statusCode, 200);
    assert.equal(starts.length, 1);
    const controlled = await server.inject({ method: 'POST', url, headers: { authorization: 'admin' }, payload: { deviceId: pilot.id, allowDeviceControl: true, operatorConfirmedOnsite: true } });
    assert.equal(controlled.statusCode, 200, controlled.body);
    assert.equal((starts[1] as { allowDeviceControl: boolean }).allowDeviceControl, true);
    assert.equal('operatorConfirmedOnsite' in (starts[1] as object), false);
  } finally { await server.close(); }
});

test('cloud voice test rejects simulator and non-admin writes; reads show only physical devices', async () => {
  const server = Fastify();
  await server.register(registerOperationsVoiceTestRoutes);
  try {
    starts = [];
    stops = [];
    const url = '/api/operations/voice-tests';
    assert.equal((await server.inject({ method: 'POST', url, headers: { authorization: 'reviewer' }, payload: { deviceId: pilot.id } })).statusCode, 403);
    assert.equal((await server.inject({ method: 'POST', url, headers: { authorization: 'admin' }, payload: { deviceId: simulator.id } })).statusCode, 404);
    assert.deepEqual(starts, []);
    const listed = await server.inject({ method: 'GET', url, headers: { authorization: 'reviewer' } });
    assert.equal(listed.statusCode, 200, listed.body);
    assert.deepEqual(listed.json().map((item: { deviceId: string }) => item.deviceId), [pilot.id]);
    assert.equal(listed.headers['cache-control'], 'no-store');
    assert.equal((await server.inject({ method: 'GET', url: `${url}/${sessions[1].id}`, headers: { authorization: 'reviewer' } })).statusCode, 404);
    assert.equal((await server.inject({ method: 'POST', url: `${url}/${sessionId}/stop`, headers: { authorization: 'reviewer' } })).statusCode, 403);
    const stopped = await server.inject({ method: 'POST', url: `${url}/${sessionId}/stop`, headers: { authorization: 'admin' } });
    assert.equal(stopped.statusCode, 200, stopped.body);
    assert.deepEqual(stops, [sessionId]);
  } finally { await server.close(); }
});

test('cloud voice test CSV export is scoped and contains no raw audio', async () => {
  const server = Fastify();
  await server.register(registerOperationsVoiceTestRoutes);
  try {
    sessions[0].result = {
      transcript: '=HYPERLINK("https://example.invalid")',
      replyText: 'reply',
      route: 'LLM',
      aiResult: { resultType: 'CHAT', intent: 'NONE' },
      safetyResult: { decision: 'APPROVED' },
      totalLatencyMs: 10,
      stages: [
        { key: 'ASR', status: 'COMPLETED', latencyMs: 2 },
        { key: 'LLM', status: 'COMPLETED', latencyMs: 5 },
        { key: 'TTS', status: 'COMPLETED', latencyMs: 3 },
      ],
      cost: { totalCny: 0 },
      commandRecord: null,
    } as never;
    const exported = await server.inject({ method: 'GET', url: `/api/operations/voice-tests/${sessionId}/export`, headers: { authorization: 'reviewer' } });
    assert.equal(exported.statusCode, 200, exported.body);
    assert.match(exported.headers['content-disposition'] as string, /voice-test-db35e5d1/);
    assert.match(exported.body, /allow_device_control/);
    assert.match(exported.body, /"asr_latency_ms","llm_latency_ms","tts_latency_ms"/);
    assert.match(exported.body, /,"10","2","5","3","0",/);
    assert.match(exported.body, /DX-PILOT-001/);
    assert.match(exported.body, /'\=HYPERLINK/);
    assert.equal((await server.inject({ method: 'GET', url: `/api/operations/voice-tests/${sessions[1].id}/export`, headers: { authorization: 'admin' } })).statusCode, 404);
  } finally { sessions[0].result = null; await server.close(); }
});
