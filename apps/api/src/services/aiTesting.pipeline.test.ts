import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import type { BatchTestRun } from '@dongxin/shared';

const replace = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports });

const runs = new Map<string, BatchTestRun>();
const pipelineCalls: unknown[] = [];
const provider = { id: 'fixture-llm', name: 'Fixture LLM', serviceType: 'LLM', enabled: true };
const asrProvider = { id: 'fixture-asr', name: 'Fixture ASR', serviceType: 'ASR', enabled: true };
const audioDatasetId = '33333333-3333-4333-8333-333333333333';
const firstAudioId = '44444444-4444-4444-8444-444444444444';
const secondAudioId = '55555555-5555-4555-8555-555555555555';
const audioPath = (id: string) => `/api/development/test-artifacts/${Buffer.from(`asr/${audioDatasetId}/${id}.wav`).toString('base64url')}`;
let asrCalls: string[] = [];
let firstAudioRecognitions = 0;
let pipelineCost = 0;
let testCases = [{
  id: 'light-on', category: 'control', inputText: '打开照明',
  expectedIntent: 'LIGHT_ON', expectedResultType: 'DEVICE_CONTROL',
  expectedSlots: {}, expectedSafetyDecision: 'APPROVED',
  requiredKeywords: [], forbiddenKeywords: [], allowDeviceAction: true,
  riskLevel: 'LOW',
}];
replace('../repositories/aiTesting.repository.js', {
  saveBatchRun: async (run: BatchTestRun) => { runs.set(run.id, run); return run; },
  listBatchRuns: async () => [...runs.values()],
  listAsrDatasets: async () => [{ id: audioDatasetId, name: '测试音频', description: '', createdAt: '', updatedAt: '', items: [
    { id: firstAudioId, fileName: 'first.wav', expectedText: '正确一', mimeType: 'audio/wav', byteLength: 5, audioUrl: audioPath(firstAudioId), createdAt: '' },
    { id: secondAudioId, fileName: 'second.wav', expectedText: '正确二', mimeType: 'audio/wav', byteLength: 6, audioUrl: audioPath(secondAudioId), createdAt: '' },
  ] }],
  readArtifact: async (path: string) => Buffer.from(path.includes(firstAudioId) ? 'first' : 'second'),
});
replace('./provider.service.js', {
  listProviders: async () => [provider, asrProvider],
  findProviderForService: (_providers: unknown, id: string, type: string) => {
    assert.equal(type, id === asrProvider.id ? 'ASR' : 'LLM');
    return id === asrProvider.id ? asrProvider : provider;
  },
  findProvider: () => provider,
  getDefaultProviderForService: async () => provider,
  listProviderSecretStatuses: async () => [],
  selectDefaultProvider: () => provider,
});
replace('./speech.service.js', {
  synthesizeSpeech: async () => { throw new Error('TTS must not run'); },
  transcribeAudio: async (input: { audioBase64: string }) => {
    const audio = Buffer.from(input.audioBase64, 'base64').toString();
    asrCalls.push(audio);
    const text = audio === 'first' && ++firstAudioRecognitions === 1 ? '错误' : audio === 'first' ? '正确一' : '正确二';
    return { status: 'COMPLETED', text, latencyMs: 5, costCny: 0.01 };
  },
});
replace('./testSet.service.js', {
  getTestSet: async () => ({
    id: 'fixture-set', name: '测试集', cases: testCases,
  }),
});
replace('./voicePipeline.service.js', {
  runLlmModuleTest: async () => { throw new Error('LLM-only path must not run'); },
  runVoicePipeline: async (input: unknown) => {
    pipelineCalls.push(input);
    return {
      aiResult: { resultType: 'DEVICE_CONTROL', intent: 'LIGHT_ON', speak: '已打开照明', slots: {} },
      safetyResult: { decision: 'APPROVED', commands: ['LIGHT_ON'] },
      stages: [], route: 'ONLINE_RULE', replyText: '已打开照明',
      totalLatencyMs: 12, cost: { totalCny: pipelineCost }, commandRecord: null,
    };
  },
});

const { startBatchTest, getBatchTestRun, retryFailedBatchTest } = await import('./aiTesting.service.js');

test('pipeline batch evaluates a text case without device dispatch or audio generation', async () => {
  runs.clear();
  pipelineCalls.length = 0;
  pipelineCost = 0;
  const queued = await startBatchTest({
    name: '完整链路', kind: 'PIPELINE', providerId: provider.id,
    testSetId: 'fixture-set', deviceId: 'DX-OPS-TEST', maxCases: 1,
  });
  let finished = await getBatchTestRun(queued.id);
  for (let attempt = 0; attempt < 50 && ['QUEUED', 'RUNNING'].includes(finished.status); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    finished = await getBatchTestRun(queued.id);
  }
  assert.equal(finished.status, 'COMPLETED');
  assert.equal(finished.summary.passed, 1);
  assert.equal(finished.items[0].actualIntent, 'LIGHT_ON');
  assert.deepEqual(pipelineCalls, [{
    deviceId: 'DX-OPS-TEST', inputSource: 'TEXT_SIMULATION',
    text: '打开照明', providerId: provider.id, applyToDevice: false,
    synthesizeSpeech: false, simulateOffline: 'MISS', requireWakeWord: false,
  }]);
});

test('batch stops before the next paid call after its estimated budget is reached', async () => {
  runs.clear();
  pipelineCalls.length = 0;
  pipelineCost = 0.2;
  testCases = [testCases[0], { ...testCases[0], id: 'light-off', inputText: '关闭照明' }];
  const queued = await startBatchTest({
    name: '费用阈值', kind: 'PIPELINE', providerId: provider.id,
    testSetId: 'fixture-set', maxCases: 2, maxCostCny: 0.1,
  });
  let finished = await getBatchTestRun(queued.id);
  for (let attempt = 0; attempt < 50 && ['QUEUED', 'RUNNING'].includes(finished.status); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    finished = await getBatchTestRun(queued.id);
  }
  assert.equal(finished.status, 'CANCELLED');
  assert.match(finished.error ?? '', /费用阈值/);
  assert.equal(finished.summary.completed, 1);
  assert.equal(finished.summary.total, 2);
  assert.equal(pipelineCalls.length, 1);
});

test('ASR retry runs only failed audio items and preserves the batch budget', async () => {
  runs.clear();
  asrCalls = [];
  firstAudioRecognitions = 0;
  const started = await startBatchTest({
    name: 'ASR 回归', kind: 'ASR', providerId: asrProvider.id,
    asrDatasetId: audioDatasetId, maxCases: 2, maxCostCny: 1,
  });
  let first = await getBatchTestRun(started.id);
  for (let attempt = 0; attempt < 50 && ['QUEUED', 'RUNNING'].includes(first.status); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    first = await getBatchTestRun(started.id);
  }
  assert.equal(first.status, 'COMPLETED');
  assert.deepEqual(asrCalls, ['first', 'second']);
  assert.equal(first.summary.failed, 1);
  const retried = await retryFailedBatchTest(first.id);
  let result = await getBatchTestRun(retried.id);
  for (let attempt = 0; attempt < 50 && ['QUEUED', 'RUNNING'].includes(result.status); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    result = await getBatchTestRun(retried.id);
  }
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.maxCostCny, 1);
  assert.deepEqual(asrCalls, ['first', 'second', 'first']);
  assert.equal(result.summary.passed, 1);
});
