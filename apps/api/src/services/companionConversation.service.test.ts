import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, mock, test } from 'node:test';
import type { VoicePipelineResponse } from '@dongxin/shared';
import { voiceConversations } from './conversation.service.js';

const replace = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports });

const originalNow = Date.now;
let timeOffsetMs = 0;
let modelReply = '刚才我们聊到太空，你更想聊月亮还是火星？';
let modelGate: Promise<void> | null = null;
let modelEntered: (() => void) | null = null;
let historyGate: Promise<void> | null = null;
let historyEntered: (() => void) | null = null;
let ttsStatus: 'COMPLETED' | 'FAILED' = 'COMPLETED';
let memoryEnabled = true;
let topics = ['天文与太空'];
const modelCalls: Array<{ history: unknown[]; rememberedTopics: string[] }> = [];
const historyCalls: Array<Record<string, unknown>> = [];
const ttsCalls: Array<{ text: string; voice?: string }> = [];
const memoryChanges: Array<boolean | 'CLEAR'> = [];

replace('../modelGateway.js', { callModel: async (input: { history: unknown[]; rememberedTopics: string[] }) => {
  modelCalls.push({ history: input.history, rememberedTopics: input.rememberedTopics });
  modelEntered?.();
  if (modelGate) await modelGate;
  return { aiResult: { resultType: 'CHAT', intent: null, confidence: 1, slots: {}, requiresConfirm: false, speak: modelReply },
    usage: { costCny: 0.002 }, latencyMs: 12 };
} });
replace('../repositories/productionVoiceHistory.repository.js', { appendProductionVoiceHistory: async (entry: Record<string, unknown>) => {
  historyCalls.push(entry);
  historyEntered?.();
  if (historyGate) await historyGate;
} });
replace('../repositories/deviceVolume.repository.js', { getDeviceVolume: async () => 60 });
replace('../repositories/deviceVoicePersonalization.repository.js', {
  getDeviceVoicePersonalization: async () => ({ memoryEnabled, ttsVoice: 'fixture-voice' }),
  activeVoiceInterestTopics: () => memoryEnabled ? topics : [],
  patchDeviceVoicePersonalization: async (_deviceId: string, values: { memoryEnabled: boolean }) => {
    memoryEnabled = values.memoryEnabled;
    memoryChanges.push(values.memoryEnabled);
  },
  clearDeviceVoiceMemory: async () => { topics = []; memoryChanges.push('CLEAR'); },
});
replace('./deviceAudioAsset.service.js', { createDeviceVoiceReplyAsset: () => ({ path: '/fixture/pcm' }) });
replace('./deviceRegistry.service.js', { getDeviceState: async () => ({ isOnline: true, activeModes: [],
  targetTemperature: 35, ambientTemperature: 25, hasOccupancy: false, voiceBroadcastEnabled: true,
  faultCode: null, updatedAt: new Date().toISOString() }) });
replace('./log.service.js', { appendLog: async () => undefined });
replace('./provider.service.js', { getDefaultProviderForService: async () => ({ id: 'fixture', type: 'MOCK' }) });
replace('./prompt.service.js', { listPrompts: async () => [], findPrompt: () => ({ id: 'fixture', systemPrompt: '' }) });
replace('./speech.service.js', { synthesizeSpeech: async (input: { text: string; voice?: string }) => {
  ttsCalls.push(input);
  return { status: ttsStatus, audioBase64: ttsStatus === 'COMPLETED' ? 'Zml4dHVyZQ==' : null,
    latencyMs: 8, costCny: 0.001 };
} });

const companion = await import('./companionConversation.service.js');

beforeEach(() => {
  timeOffsetMs = 0;
  Date.now = () => originalNow() + timeOffsetMs;
  modelReply = '刚才我们聊到太空，你更想聊月亮还是火星？';
  modelGate = null;
  modelEntered = null;
  historyGate = null;
  historyEntered = null;
  ttsStatus = 'COMPLETED';
  memoryEnabled = true;
  topics = ['天文与太空'];
  modelCalls.length = 0;
  historyCalls.length = 0;
  ttsCalls.length = 0;
  memoryChanges.length = 0;
});
afterEach(() => { Date.now = originalNow; });

async function startConversation(transcript: string, deviceId = randomUUID()) {
  const aiResult = { resultType: 'CHAT' as const, intent: null, confidence: 1,
    slots: {}, requiresConfirm: false, speak: '我在听。' };
  const conversationId = await voiceConversations.run({ deviceId, channel: 'pipeline' }, {}, async ({ id }) => ({
    value: id, turn: { text: transcript, aiResult, replyText: aiResult.speak },
  }));
  const afterTurnId = randomUUID();
  const finishSpeech = companion.beginDeviceConversationSpeech(deviceId);
  companion.recordDeviceConversationTurn(deviceId, {
    sessionId: afterTurnId, conversationId, inputSource: 'DEVICE_AUDIO', transcript,
    aiResult, replyText: aiResult.speak, ttsAudioPath: '/fixture/initial', stages: [],
  } as unknown as VoicePipelineResponse);
  const request = (turnId: string = afterTurnId) => ({ deviceId, conversationId, afterTurnId: turnId, silenceMs: 10_000 });
  return { deviceId, conversationId, afterTurnId, request, finishSpeech };
}

async function continueConversation(deviceId: string, conversationId: string, transcript: string) {
  const aiResult = { resultType: 'CHAT' as const, intent: null, confidence: 1,
    slots: {}, requiresConfirm: false, speak: '我在听。' };
  await voiceConversations.run({ deviceId, channel: 'pipeline' }, { conversationId, requireExisting: true }, async () => ({
    value: undefined, turn: { text: transcript, aiResult, replyText: aiResult.speak },
  }));
  const afterTurnId = randomUUID();
  const finishSpeech = companion.beginDeviceConversationSpeech(deviceId);
  companion.recordDeviceConversationTurn(deviceId, {
    sessionId: afterTurnId, conversationId, inputSource: 'DEVICE_AUDIO', transcript,
    aiResult, replyText: aiResult.speak, ttsAudioPath: '/fixture/next', stages: [],
  } as unknown as VoicePipelineResponse);
  const request = () => ({ deviceId, conversationId, afterTurnId, silenceMs: 10_000 });
  return { afterTurnId, request, finishSpeech };
}

async function claimWhenReady(request: () => { deviceId: string; conversationId: string; afterTurnId: string; silenceMs: number }) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const response = await companion.requestDeviceIdleFollowup(request());
    if (response.reason !== 'PREPARING') return response;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('Companion preparation did not settle');
}

async function waitFor(check: () => boolean) {
  for (let attempt = 0; attempt < 30; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('Background work did not reach the expected stage');
}

test('production voice sessions stay marked active between turns until conversation closes', async () => {
  const turn = await startConversation('今天心情怎么样');
  assert.equal(companion.isDeviceConversationActive(turn.deviceId), true);
  turn.finishSpeech();
  assert.equal(companion.isDeviceConversationActive(turn.deviceId), true);
  await voiceConversations.run({ deviceId: turn.deviceId, channel: 'pipeline' },
    { conversationId: turn.conversationId, requireExisting: true }, async () => ({ value: undefined, end: true }));
  assert.equal(companion.isDeviceConversationActive(turn.deviceId), false);
});

test('server clock and device silence must both reach ten seconds before any prompt', async () => {
  const turn = await startConversation('聊聊太空');
  turn.finishSpeech();
  await assert.rejects(companion.requestDeviceIdleFollowup({ ...turn.request(), silenceMs: 9_999 }));
  const early = await companion.requestDeviceIdleFollowup(turn.request());
  assert.equal(early.shouldSpeak, false);
  assert.equal(early.reason, 'TOO_SOON');
  assert.equal(historyCalls.length, 0, 'preparation alone must not create a delivered turn');
  assert.equal(voiceConversations.snapshot({ deviceId: turn.deviceId, channel: 'pipeline' }, turn.conversationId)?.messages.length, 2);
  timeOffsetMs = 10_001;
  const ready = await claimWhenReady(turn.request);
  assert.equal(ready.shouldSpeak, true);
  assert.equal(ready.companionMode, 'STANDARD');
  assert.equal(ready.allowIdleFollowup, false);
  assert.equal(ready.volumePercent, 60);
  assert.equal(ready.ttsAudioPath, '/fixture/pcm');
  assert.equal(ttsCalls[0]?.voice, 'fixture-voice');
  assert.equal(modelCalls.length, 1);
  assert.equal(historyCalls[0]?.safetyDecision, 'NO_ACTION');
  assert.equal(historyCalls[0]?.commandStatus, null);
  assert.equal(historyCalls[0]?.route, 'PROACTIVE');
  assert.equal(voiceConversations.snapshot({ deviceId: turn.deviceId, channel: 'pipeline' }, turn.conversationId)?.messages.length, 3);
  assert.equal((await companion.requestDeviceIdleFollowup(turn.request())).reason, 'STALE_TURN');
  voiceConversations.reset({ deviceId: turn.deviceId, channel: 'pipeline' });
});

test('simultaneous idle claims emit no more than one prompt for the same turn', async () => {
  const turn = await startConversation('陪我聊会儿');
  turn.finishSpeech();
  await waitFor(() => ttsCalls.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 1));
  timeOffsetMs = 20_000;
  const results = await Promise.all([
    companion.requestDeviceIdleFollowup(turn.request()),
    companion.requestDeviceIdleFollowup(turn.request()),
  ]);
  assert.equal(results.filter((item) => item.shouldSpeak).length, 1);
  assert.equal(historyCalls.length, 1);
  voiceConversations.reset({ deviceId: turn.deviceId, channel: 'pipeline' });
});

test('ordinary conversation can prompt again after a user reply and stops when asked for quiet', async () => {
  const first = await startConversation('今天有点累');
  first.finishSpeech();
  timeOffsetMs += 20_000;
  const firstFollowup = await claimWhenReady(first.request);
  assert.equal(firstFollowup.shouldSpeak, true);
  assert.equal(firstFollowup.allowIdleFollowup, false);

  const userReply = await continueConversation(first.deviceId, first.conversationId, '好啊，讲个太空的故事');
  userReply.finishSpeech();
  timeOffsetMs += 20_000;
  const secondFollowup = await claimWhenReady(userReply.request);
  assert.equal(secondFollowup.shouldSpeak, true);
  assert.equal(secondFollowup.companionMode, 'STANDARD');
  assert.equal(historyCalls.length, 2);

  const quiet = await continueConversation(first.deviceId, first.conversationId, '我想安静一会儿。');
  quiet.finishSpeech();
  timeOffsetMs += 20_000;
  assert.equal((await companion.requestDeviceIdleFollowup(quiet.request())).reason, 'NOT_ELIGIBLE');
  assert.equal(historyCalls.length, 2);
  voiceConversations.reset({ deviceId: first.deviceId, channel: 'pipeline' });
});

test('companion mode allows three bounded prompts and remembers assistant follow-ups', async () => {
  const turn = await startConversation('陪我聊会儿');
  turn.finishSpeech();
  assert.deepEqual(companion.getDeviceCompanionStatus(turn.deviceId, turn.conversationId),
    { companionMode: 'COMPANION', allowIdleFollowup: true });
  let afterTurnId: string = turn.afterTurnId;
  for (let index = 0; index < 3; index++) {
    timeOffsetMs += 16_000;
    const result = await claimWhenReady(() => turn.request(afterTurnId));
    assert.equal(result.shouldSpeak, true);
    assert.equal(result.companionMode, 'COMPANION');
    assert.equal(result.allowIdleFollowup, index < 2);
    afterTurnId = result.turnId!;
  }
  assert.equal(modelCalls.length, 3);
  assert.ok(modelCalls[1]?.history.some((message) => typeof message === 'object' && message !== null
    && 'content' in message && String(message.content).includes('proactive')));
  timeOffsetMs += 16_000;
  assert.equal((await companion.requestDeviceIdleFollowup(turn.request(afterTurnId))).reason, 'NOT_ELIGIBLE');
  assert.equal(historyCalls.length, 3);
  voiceConversations.reset({ deviceId: turn.deviceId, channel: 'pipeline' });
});

test('quiet request and a new user utterance suppress pending follow-ups', async () => {
  const quiet = await startConversation('别主动搭话');
  quiet.finishSpeech();
  assert.equal(companion.getDeviceCompanionStatus(quiet.deviceId, quiet.conversationId).allowIdleFollowup, false);
  timeOffsetMs = 20_000;
  assert.equal((await companion.requestDeviceIdleFollowup(quiet.request())).reason, 'NOT_ELIGIBLE');
  const turn = await startConversation('陪我聊会儿');
  timeOffsetMs += 20_000;
  let entered!: () => void;
  const modelStarted = new Promise<void>((resolve) => { entered = resolve; });
  modelEntered = entered;
  let release!: () => void;
  modelGate = new Promise<void>((resolve) => { release = resolve; });
  turn.finishSpeech();
  await modelStarted;
  const endSpeech = companion.beginDeviceConversationSpeech(turn.deviceId);
  release();
  const cancelled = await companion.requestDeviceIdleFollowup(turn.request());
  endSpeech();
  assert.equal(cancelled.shouldSpeak, false);
  assert.equal(cancelled.reason, 'USER_SPEAKING');
  assert.equal(historyCalls.length, 0);
  assert.equal(companion.getDeviceCompanionStatus(turn.deviceId, turn.conversationId).allowIdleFollowup, false);
  voiceConversations.reset({ deviceId: quiet.deviceId, channel: 'pipeline' });
  voiceConversations.reset({ deviceId: turn.deviceId, channel: 'pipeline' });
});

test('quiet request persists across ordinary turns until explicit companion request or a new conversation', async () => {
  const quiet = await startConversation('安静点');
  quiet.finishSpeech();
  timeOffsetMs = 20_000;
  assert.equal((await companion.requestDeviceIdleFollowup(quiet.request())).reason, 'NOT_ELIGIBLE');

  const ordinary = await continueConversation(quiet.deviceId, quiet.conversationId, '今天聊点太空');
  ordinary.finishSpeech();
  timeOffsetMs += 20_000;
  assert.equal(companion.getDeviceCompanionStatus(quiet.deviceId, quiet.conversationId).allowIdleFollowup, false);
  assert.equal((await companion.requestDeviceIdleFollowup(ordinary.request())).reason, 'NOT_ELIGIBLE');
  assert.equal(modelCalls.length, 0);

  const companionTurn = await continueConversation(quiet.deviceId, quiet.conversationId, '陪我聊会儿');
  companionTurn.finishSpeech();
  assert.deepEqual(companion.getDeviceCompanionStatus(quiet.deviceId, quiet.conversationId),
    { companionMode: 'COMPANION', allowIdleFollowup: true });
  timeOffsetMs += 20_000;
  assert.equal((await claimWhenReady(companionTurn.request)).shouldSpeak, true);

  const newConversation = await startConversation('聊聊太空', quiet.deviceId);
  newConversation.finishSpeech();
  assert.deepEqual(companion.getDeviceCompanionStatus(newConversation.deviceId, newConversation.conversationId),
    { companionMode: 'STANDARD', allowIdleFollowup: true });
  voiceConversations.reset({ deviceId: quiet.deviceId, channel: 'pipeline' });
});

test('slow history persistence does not hold the idle response or a later user utterance', async () => {
  const turn = await startConversation('聊聊太空');
  turn.finishSpeech();
  timeOffsetMs = 20_000;
  let entered!: () => void;
  const historyStarted = new Promise<void>((resolve) => { entered = resolve; });
  historyEntered = entered;
  let release!: () => void;
  historyGate = new Promise<void>((resolve) => { release = resolve; });
  const pending = claimWhenReady(turn.request);
  await historyStarted;
  const result = await pending;
  assert.equal(result.shouldSpeak, true);
  const endSpeech = companion.beginDeviceConversationSpeech(turn.deviceId);
  release();
  endSpeech();
  assert.equal(companion.getDeviceCompanionStatus(turn.deviceId, turn.conversationId).allowIdleFollowup, false);
  voiceConversations.reset({ deviceId: turn.deviceId, channel: 'pipeline' });
});

test('failed background TTS emits no prompt and can retry once without blocking idle polling', async () => {
  const turn = await startConversation('讲个笑话');
  ttsStatus = 'FAILED';
  turn.finishSpeech();
  await waitFor(() => ttsCalls.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 1));
  timeOffsetMs = 20_000;
  assert.equal(historyCalls.length, 0);
  assert.equal(companion.getDeviceCompanionStatus(turn.deviceId, turn.conversationId).allowIdleFollowup, true);
  ttsStatus = 'COMPLETED';
  const retry = await claimWhenReady(turn.request);
  assert.equal(retry.shouldSpeak, true);
  assert.equal(ttsCalls.length, 2);
  voiceConversations.reset({ deviceId: turn.deviceId, channel: 'pipeline' });
});

test('shared device memory can be disabled, cleared and re-enabled by voice without control', async () => {
  assert.match((await companion.handleDeviceMemoryVoiceCommand('fixture-device', '不要记住我。'))!, /清除/);
  assert.deepEqual(memoryChanges, [false, 'CLEAR']);
  assert.equal(memoryEnabled, false);
  assert.match((await companion.handleDeviceMemoryVoiceCommand('fixture-device', '开启记忆'))!, /非敏感/);
  assert.deepEqual(memoryChanges, [false, 'CLEAR', true]);
  assert.equal(await companion.handleDeviceMemoryVoiceCommand('fixture-device', '打开照明'), null);
});
