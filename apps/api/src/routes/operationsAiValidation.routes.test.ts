import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import Fastify from 'fastify';
import { ApiError } from '../http/apiError.js';

let previewCalls = 0;
let batchCalls: unknown[] = [];
let pipelineCalls: unknown[] = [];
let companionCalls: unknown[] = [];
const runId = '11111111-1111-4111-8111-111111111111';
const datasetId = '22222222-2222-4222-8222-222222222222';
let datasets: Array<{ id: string; items: unknown[] }> = [];
const replace = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports });

replace('../services/operationsAuth.service.js', {
  requireOperationsRole: (authorization: string | undefined, roles: string[]) => {
    const role = authorization === 'admin' || authorization === 'other-admin' ? 'ADMIN' : authorization === 'viewer' ? 'REVIEWER' : null;
    if (!role || !roles.includes(role)) throw new ApiError(403, 'FORBIDDEN', '无权限');
    return { username: authorization, role };
  },
});
replace('../services/aiTesting.service.js', {
  addAsrDatasetItem: async (id: string, item: unknown) => {
    const dataset = datasets.find((value) => value.id === id)!;
    dataset.items.push({ id: 'audio-item', ...item as object });
    return dataset;
  },
  createAsrDataset: async () => { const dataset = { id: datasetId, items: [] }; datasets.push(dataset); return dataset; },
  deleteAsrDataset: async (id: string) => { datasets = datasets.filter((item) => item.id !== id); },
  deleteBatchTestRun: async () => undefined,
  listAsrDatasets: async () => datasets,
  getTestArtifact: async () => ({ mimeType: 'audio/wav', data: Buffer.from('RIFF') }),
  retryFailedBatchTest: async (id: string) => ({ id: runId, retriedFrom: id }),
  cancelBatchTest: async () => ({ id: runId, status: 'CANCELLED' }),
  exportBatchTestRun: async () => ({ fileName: 'fixture.csv', contentType: 'text/csv', body: 'test' }),
  getBatchTestRun: async () => ({ id: runId, kind: 'ASR', status: 'COMPLETED', maxCases: 20, maxCostCny: 2 }),
  listBatchTestRuns: async () => [],
  startBatchTest: async (input: { kind: string }) => { batchCalls.push(input); return { id: runId, kind: input.kind, status: 'QUEUED' }; },
});
replace('../services/testSet.service.js', { listTestSetSummaries: async () => [{ id: 'standard', name: '标准测试集' }] });
replace('../services/log.service.js', { appendLog: async () => ({ id: 'audit-fixture' }) });
replace('../services/deviceRegistry.service.js', { getDevice: async (id: string) => ({ id }) });
replace('../services/speech.service.js', {
  synthesizeSpeech: async () => ({ status: 'COMPLETED', audioBase64: 'UklGRg==', audioMimeType: 'audio/wav', latencyMs: 10 }),
});
const { voiceConversations } = await import('../services/conversation.service.js');
replace('../services/voicePipeline.service.js', {
  runVoicePipeline: async (input: unknown, options?: { conversationUserId: string; requireExistingConversation: boolean }) => {
    if (options) {
      companionCalls.push({ input, options });
      const { deviceId, conversationId } = input as { deviceId: string; conversationId: string };
      return voiceConversations.run({ deviceId, channel: 'pipeline-test', userId: options.conversationUserId },
        { conversationId, requireExisting: options.requireExistingConversation }, async ({ id, messages }) => ({
          value: { conversationId: id, replyText: '我听到了', ttsAudioBase64: 'UklGRg==', ttsAudioMimeType: 'audio/wav',
            totalLatencyMs: 10, stages: [], previousMessages: messages.length },
        }));
    }
    pipelineCalls.push(input);
    return { aiResult: { resultType: 'DEVICE_CONTROL', intent: 'LIGHT_ON', speak: '测试' }, safetyResult: { decision: 'APPROVED', commands: [] }, stages: [], totalLatencyMs: 10, cost: { totalCny: 0 }, route: 'ONLINE_RULE', replyText: '测试', commandRecord: null };
  },
  runLlmModuleTest: async () => {
    previewCalls++;
    return { aiResult: { resultType: 'DEVICE_CONTROL', intent: 'LIGHT_ON', speak: '测试' }, safetyResult: { decision: 'APPROVED', commands: [] }, latencyMs: 10, usage: { costCny: 0.01 }, error: null };
  },
});

const { registerOperationsAiValidationRoutes } = await import('./operationsAiValidation.routes.js');

test('companion preview keeps a scoped conversation and rejects physical control parameters', async () => {
  const server = Fastify();
  server.setErrorHandler((error, _request, reply) => reply.code(error instanceof ApiError ? error.statusCode : 422).send());
  await server.register(registerOperationsAiValidationRoutes);
  const url = '/api/operations/ai-validation/companion-preview';
  const enter = { step: 'ENTER', deviceId: 'fixture-companion' };
  const post = (payload: object, authorization = 'admin') =>
    server.inject({ method: 'POST', url, payload, headers: { authorization } });
  try {
    assert.equal((await post(enter, 'viewer')).statusCode, 403);
    assert.equal((await post({ ...enter, playToDevice: true })).statusCode, 422);
    const response = await post(enter);
    assert.equal(response.statusCode, 200);
    const { conversationId } = response.json();
    assert.equal(response.json().audioMimeType, 'audio/wav');
    const scope = { deviceId: enter.deviceId, channel: 'pipeline-test' as const, userId: 'admin' };
    assert.equal(voiceConversations.snapshot(scope, conversationId)?.messages.length, 1);
    const reply = { step: 'REPLY', deviceId: enter.deviceId, conversationId, text: '今天有点累' };
    assert.equal((await post({ ...reply, applyToDevice: true })).statusCode, 422);
    assert.equal((await post(reply, 'other-admin')).statusCode, 409);
    assert.equal((await post(reply)).json().conversationId, conversationId);
    assert.deepEqual(companionCalls.at(-1), { input: {
      deviceId: enter.deviceId, inputSource: 'TEXT_SIMULATION', text: reply.text, conversationId,
      applyToDevice: false, synthesizeSpeech: true, simulateOffline: 'MISS', requireWakeWord: false,
      replyStyle: 'LIVELY', llmTemperature: 0.55,
    }, options: { conversationChannel: 'pipeline-test', conversationUserId: 'admin', requireExistingConversation: true } });
    voiceConversations.reset(scope);
  } finally {
    await server.close();
  }
});

test('operations preview defaults to a safe full-pipeline text preview', async () => {
  const server = Fastify();
  await server.register(registerOperationsAiValidationRoutes);
  try {
    previewCalls = 0;
    pipelineCalls = [];
    const denied = await server.inject({ method: 'POST', url: '/api/operations/ai-validation/preview', headers: { authorization: 'viewer' }, payload: { text: '开灯', providerId: 'llm' } });
    assert.equal(denied.statusCode, 403);
    assert.equal(previewCalls, 0);
    assert.equal(pipelineCalls.length, 0);
    const allowed = await server.inject({ method: 'POST', url: '/api/operations/ai-validation/preview', headers: { authorization: 'admin' }, payload: { text: '开灯', providerId: 'llm', applyToDevice: true, synthesizeSpeech: true } });
    assert.equal(allowed.statusCode, 200);
    assert.equal(previewCalls, 0);
    assert.deepEqual(pipelineCalls, [{ deviceId: 'DX-OPS-TEST', inputSource: 'TEXT_SIMULATION', text: '开灯', providerId: 'llm', applyToDevice: false, synthesizeSpeech: false, simulateOffline: 'MISS', requireWakeWord: false }]);
    assert.equal(allowed.json().deviceCommandDispatched, false);
    assert.equal(allowed.json().auditRecorded, true);
    assert.equal(allowed.json().mode, 'PIPELINE');
    const llm = await server.inject({ method: 'POST', url: '/api/operations/ai-validation/preview', headers: { authorization: 'admin' }, payload: { text: '开灯', providerId: 'llm', mode: 'LLM' } });
    assert.equal(llm.statusCode, 200);
    assert.equal(previewCalls, 1);
  } finally { await server.close(); }
});

test('operations batch supports four modes with 20-case and 10-CNY bounds', async () => {
  const server = Fastify();
  await server.register(registerOperationsAiValidationRoutes);
  try {
    batchCalls = [];
    const path = '/api/operations/ai-validation/runs';
    const body = { name: '合同测试', providerId: 'llm', testSetId: 'standard', maxCases: 20, maxCostCny: 2 };
    assert.equal((await server.inject({ method: 'POST', url: path, headers: { authorization: 'viewer' }, payload: body })).statusCode, 403);
    assert.equal(batchCalls.length, 0);
    assert.notEqual((await server.inject({ method: 'POST', url: path, headers: { authorization: 'admin' }, payload: { ...body, maxCases: 21 } })).statusCode, 200);
    assert.notEqual((await server.inject({ method: 'POST', url: path, headers: { authorization: 'admin' }, payload: { ...body, maxCostCny: 11 } })).statusCode, 200);
    assert.notEqual((await server.inject({ method: 'POST', url: path, headers: { authorization: 'admin' }, payload: { ...body, mode: 'ASR' } })).statusCode, 200);
    assert.equal(batchCalls.length, 0);
    assert.equal((await server.inject({ method: 'POST', url: path, headers: { authorization: 'admin' }, payload: body })).statusCode, 200);
    assert.deepEqual(batchCalls, [{ ...body, kind: 'PIPELINE', repeatCount: 1, caseIds: [] }]);
    assert.equal((await server.inject({ method: 'POST', url: path, headers: { authorization: 'admin' }, payload: { ...body, mode: 'LLM' } })).statusCode, 200);
    assert.deepEqual(batchCalls[1], { ...body, kind: 'LLM', repeatCount: 1, caseIds: [] });
    assert.equal((await server.inject({ method: 'POST', url: path, headers: { authorization: 'admin' }, payload: { ...body, mode: 'TTS' } })).statusCode, 200);
    assert.deepEqual(batchCalls[2], { ...body, kind: 'TTS', repeatCount: 1, caseIds: [] });
    const asr = { name: 'ASR 测试', providerId: 'asr', asrDatasetId: datasetId, maxCases: 5, maxCostCny: 1, mode: 'ASR' };
    assert.equal((await server.inject({ method: 'POST', url: path, headers: { authorization: 'admin' }, payload: asr })).statusCode, 200);
    assert.deepEqual(batchCalls[3], { name: asr.name, providerId: asr.providerId, asrDatasetId: asr.asrDatasetId,
      maxCases: asr.maxCases, maxCostCny: asr.maxCostCny, kind: 'ASR', repeatCount: 1, caseIds: [] });
  } finally { await server.close(); }
});

test('audio dataset, artifact and retry endpoints require operations authorization', async () => {
  const server = Fastify();
  await server.register(registerOperationsAiValidationRoutes);
  try {
    datasets = [];
    const base = '/api/operations/ai-validation';
    assert.equal((await server.inject({ method: 'POST', url: `${base}/asr-datasets`, headers: { authorization: 'viewer' }, payload: { name: '语音' } })).statusCode, 403);
    assert.equal((await server.inject({ method: 'POST', url: `${base}/asr-datasets`, headers: { authorization: 'admin' }, payload: { name: '语音' } })).statusCode, 200);
    const upload = { fileName: 'test.wav', expectedText: '小东小东', mimeType: 'audio/wav', audioBase64: Buffer.from('RIFF').toString('base64') };
    assert.equal((await server.inject({ method: 'POST', url: `${base}/asr-datasets/${datasetId}/items`, headers: { authorization: 'viewer' }, payload: upload })).statusCode, 403);
    assert.equal((await server.inject({ method: 'POST', url: `${base}/asr-datasets/${datasetId}/items`, headers: { authorization: 'admin' }, payload: upload })).statusCode, 200);
    assert.equal(datasets[0].items.length, 1);
    assert.equal((await server.inject({ method: 'GET', url: `${base}/artifacts/YXNyL3QvdC53YXY` })).statusCode, 403);
    assert.equal((await server.inject({ method: 'GET', url: `${base}/artifacts/YXNyL3QvdC53YXY`, headers: { authorization: 'viewer' } })).statusCode, 200);
    assert.equal((await server.inject({ method: 'POST', url: `${base}/runs/${runId}/retry`, headers: { authorization: 'viewer' } })).statusCode, 403);
    assert.equal((await server.inject({ method: 'POST', url: `${base}/runs/${runId}/retry`, headers: { authorization: 'admin' } })).statusCode, 200);
    assert.equal((await server.inject({ method: 'GET', url: `${base}/runs/${runId}/export/json`, headers: { authorization: 'viewer' } })).statusCode, 200);
  } finally { await server.close(); }
});
