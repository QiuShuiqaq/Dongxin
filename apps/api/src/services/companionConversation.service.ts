import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import type { VoicePipelineResponse } from '@dongxin/shared';
import { callModel } from '../modelGateway.js';
import { appendProductionVoiceHistory } from '../repositories/productionVoiceHistory.repository.js';
import { getDeviceVolume } from '../repositories/deviceVolume.repository.js';
import {
  activeVoiceInterestTopics,
  clearDeviceVoiceMemory,
  getDeviceVoicePersonalization,
  patchDeviceVoicePersonalization,
} from '../repositories/deviceVoicePersonalization.repository.js';
import { assertWorkActive, runVoiceWork } from '../runtime/workload.js';
import { createDeviceVoiceReplyAsset } from './deviceAudioAsset.service.js';
import { asksForVoiceQuiet, isConversationEnd, voiceConversations } from './conversation.service.js';
import type { ConversationMessage } from './conversation.service.js';
import { getDeviceState } from './deviceRegistry.service.js';
import { appendLog } from './log.service.js';
import { getDefaultProviderForService } from './provider.service.js';
import { findPrompt, listPrompts } from './prompt.service.js';
import { synthesizeSpeech } from './speech.service.js';

type CompanionMode = 'STANDARD' | 'COMPANION';
type IdleResponse = {
  shouldSpeak: boolean;
  turnId: string | null;
  replyText: string;
  ttsAudioPath: string | null;
  volumePercent: number;
  companionMode: CompanionMode;
  allowIdleFollowup: boolean;
  reason: string;
};
type GeneratedFollowup = { text: string; llmLatencyMs: number | null; llmCostCny: number; llmAttempted: boolean; costIncomplete: boolean };
type PreparedFollowup = {
  afterTurnId: string;
  text: string;
  audioPath: string;
  generated: GeneratedFollowup;
  ttsLatencyMs: number | null;
  ttsCostCny: number | null;
  preparationLatencyMs: number;
};
type Session = {
  deviceId: string;
  conversationId: string;
  mode: CompanionMode;
  quiet: boolean;
  lastTurnId: string;
  eligible: boolean;
  unansweredPrompts: number;
  lastPromptAt: number;
  generation: number;
  inFlight: AbortController | null;
  prepared: PreparedFollowup | null;
  preparationAttempts: number;
  preparationError: string | null;
  updatedAt: number;
};

const IdleRequestSchema = z.object({
  deviceId: z.string().min(1),
  conversationId: z.string().uuid(),
  afterTurnId: z.string().uuid(),
  silenceMs: z.number().int().min(10_000).max(120_000),
}).strict();
const sessions = new Map<string, Session>();
const speechInFlight = new Map<string, number>();
const MAX_SESSION_AGE_MS = 5 * 60_000;
const MAX_SESSIONS = 1000;
const MIN_IDLE_SILENCE_MS = 10_000;
const MIN_COMPANION_GAP_MS = 15_000;

/** True while a production voice conversation is still active for a device. */
export function isDeviceConversationActive(deviceId: string): boolean {
  expireSessions();
  if (speechInFlight.has(deviceId)) return true;
  const now = Date.now();
  return [...sessions.values()].some((session) => session.deviceId === deviceId &&
    now - session.updatedAt < MAX_SESSION_AGE_MS &&
    voiceConversations.snapshot({ deviceId, channel: 'pipeline' }, session.conversationId) !== null);
}

export function beginDeviceConversationSpeech(deviceId: string): () => void {
  speechInFlight.set(deviceId, (speechInFlight.get(deviceId) ?? 0) + 1);
  for (const session of sessions.values()) {
    if (session.deviceId !== deviceId) continue;
    session.generation++;
    session.eligible = false;
    session.prepared = null;
    session.inFlight?.abort();
  }
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const remaining = (speechInFlight.get(deviceId) ?? 1) - 1;
    if (remaining > 0) speechInFlight.set(deviceId, remaining);
    else {
      speechInFlight.delete(deviceId);
      for (const session of sessions.values()) {
        if (session.deviceId === deviceId) prepareFollowupInBackground(session);
      }
    }
  };
}

export async function handleDeviceMemoryVoiceCommand(deviceId: string, text: string): Promise<string | null> {
  const normalized = text.replace(/[，。！？、,.!?\s]/g, '');
  if (/^(?:关闭记忆|别记住我|不要记住我|别再记住我的兴趣|不要记录我的兴趣)$/.test(normalized)) {
    await patchDeviceVoicePersonalization(deviceId, { memoryEnabled: false });
    await clearDeviceVoiceMemory(deviceId);
    return '好的，已清除这台设备的共享兴趣记忆，之后也不会继续记录。';
  }
  if (/^(?:清除记忆|清空记忆|忘记我的兴趣|忘掉上次聊的兴趣)$/.test(normalized)) {
    await clearDeviceVoiceMemory(deviceId);
    return '已清除这台设备保存的兴趣话题。';
  }
  if (/^(?:开启记忆|打开记忆|可以记住我的兴趣)$/.test(normalized)) {
    await patchDeviceVoicePersonalization(deviceId, { memoryEnabled: true });
    return '好的，我只记住这台设备上的非敏感兴趣话题，不会辨认是谁。';
  }
  return null;
}

export function recordDeviceConversationTurn(deviceId: string, response: VoicePipelineResponse): void {
  const conversationId = response.conversationId;
  if (!conversationId || response.inputSource !== 'DEVICE_AUDIO') return;
  expireSessions();
  for (const [id, session] of sessions) {
    if (session.deviceId === deviceId && id !== conversationId) {
      session.inFlight?.abort();
      sessions.delete(id);
    }
  }
  const existing = sessions.get(conversationId);
  existing?.inFlight?.abort();
  const transcript = response.transcript?.trim() ?? '';
  const companionRequested = asksForCompanion(transcript);
  const quietRequested = asksForVoiceQuiet(transcript);
  const quiet = companionRequested ? false : quietRequested ? true : existing?.quiet ?? false;
  const mode = companionRequested ? 'COMPANION'
    : quietRequested ? 'STANDARD' : existing?.mode ?? 'STANDARD';
  const userReplied = !!transcript && !response.stages.some((stage) => stage.key === 'ASR' && stage.status === 'FAILED')
    && !(transcript.replace(/[，。！？、,.!?\s]/g, '') === '我在' && response.route === 'ONLINE_RULE' && !response.ttsAudioPath);
  const eligible = userReplied && response.aiResult.resultType === 'CHAT' && !!response.replyText.trim()
    && !!response.ttsAudioPath && !isConversationEnd(transcript) && !quiet
    && !response.stages.some((stage) => stage.key === 'TTS' && stage.status === 'FAILED');
  sessions.set(conversationId, {
    deviceId,
    conversationId,
    mode,
    quiet,
    lastTurnId: response.sessionId,
    eligible,
    unansweredPrompts: userReplied ? 0 : existing?.unansweredPrompts ?? 0,
    lastPromptAt: userReplied ? 0 : existing?.lastPromptAt ?? 0,
    generation: existing?.generation ?? 0,
    inFlight: null,
    prepared: null,
    preparationAttempts: 0,
    preparationError: null,
    updatedAt: Date.now(),
  });
  if (sessions.size > MAX_SESSIONS) {
    const oldest = [...sessions.values()].sort((a, b) => a.updatedAt - b.updatedAt)[0];
    oldest?.inFlight?.abort();
    if (oldest) sessions.delete(oldest.conversationId);
  }
}

export function getDeviceCompanionStatus(deviceId: string, conversationId?: string): {
  companionMode: CompanionMode; allowIdleFollowup: boolean;
} {
  const session = conversationId ? sessions.get(conversationId) : undefined;
  if (!session || session.deviceId !== deviceId || !voiceConversations.snapshot({ deviceId, channel: 'pipeline' }, conversationId!)) {
    return { companionMode: 'STANDARD', allowIdleFollowup: false };
  }
  return { companionMode: session.mode, allowIdleFollowup: canPrompt(session) };
}

export async function requestDeviceIdleFollowup(requestBody: unknown): Promise<IdleResponse> {
  const request = IdleRequestSchema.parse(requestBody);
  expireSessions();
  const session = sessions.get(request.conversationId);
  const skip = async (reason: string): Promise<IdleResponse> => ({
    shouldSpeak: false, turnId: null, replyText: '', ttsAudioPath: null,
    volumePercent: await getDeviceVolume(request.deviceId),
    companionMode: session?.deviceId === request.deviceId ? session.mode : 'STANDARD',
    allowIdleFollowup: session?.deviceId === request.deviceId ? canPrompt(session) : false,
    reason,
  });
  if (!session || session.deviceId !== request.deviceId) return skip('NO_ACTIVE_SESSION');
  if (!voiceConversations.snapshot({ deviceId: request.deviceId, channel: 'pipeline' }, request.conversationId)) return skip('NO_ACTIVE_SESSION');
  if (session.lastTurnId !== request.afterTurnId) return skip('STALE_TURN');
  if (speechInFlight.has(request.deviceId)) return skip('USER_SPEAKING');
  if (!canPrompt(session)) return skip('NOT_ELIGIBLE');
  if (Date.now() - session.updatedAt < MIN_IDLE_SILENCE_MS) return skip('TOO_SOON');
  if (session.lastPromptAt && Date.now() - session.lastPromptAt < MIN_COMPANION_GAP_MS) return skip('TOO_SOON');
  if (session.prepared?.afterTurnId !== request.afterTurnId) session.prepared = null;
  if (!session.prepared) {
    if (!session.inFlight && session.preparationAttempts < 2) prepareFollowupInBackground(session);
    return skip(session.inFlight ? 'PREPARING' : session.preparationError ?? 'PREPARATION_FAILED');
  }
  if (session.inFlight) return skip('PREPARING');
  const prepared = session.prepared;
  const controller = new AbortController();
  session.inFlight = controller;
  const generation = session.generation;
  try {
    const response = await runVoiceWork(request.deviceId, () => voiceConversations.run<IdleResponse>(
      { deviceId: request.deviceId, channel: 'pipeline' },
      { conversationId: request.conversationId, requireExisting: true },
      async () => {
        if (!isCurrent(session, request.afterTurnId, generation) || session.prepared !== prepared) {
          return { value: await skip('USER_SPEAKING') };
        }
        const volumePercent = await getDeviceVolume(request.deviceId);
        assertWorkActive();
        if (!isCurrent(session, request.afterTurnId, generation) || session.prepared !== prepared) {
          return { value: await skip('USER_SPEAKING') };
        }
        const turnId = randomUUID();
        session.lastTurnId = turnId;
        session.unansweredPrompts++;
        session.lastPromptAt = Date.now();
        session.eligible = canPrompt(session);
        session.updatedAt = Date.now();
        session.prepared = null;
        session.preparationAttempts = 0;
        return { value: {
          shouldSpeak: true, turnId, replyText: prepared.text, ttsAudioPath: prepared.audioPath,
          volumePercent, companionMode: session.mode,
          allowIdleFollowup: session.eligible, reason: 'READY',
        } satisfies IdleResponse, assistantReply: prepared.text };
      },
    ), { priority: 0, signal: controller.signal });
    if (!isGenerationActive(session, generation)) return skip('USER_SPEAKING');
    if (response.shouldSpeak) recordDeliveredFollowup(session, response, prepared);
    return response;
  } catch (error) {
    const cancelled = controller.signal.aborted;
    if (!cancelled) await appendLog({ type: 'ERROR', summary: 'Conversation idle follow-up failed', payload: {
      deviceId: request.deviceId, conversationId: request.conversationId,
      error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
    } });
    return skip(cancelled ? 'USER_SPEAKING' : 'DELIVERY_FAILED');
  } finally {
    if (session.inFlight === controller) session.inFlight = null;
    if (isGenerationActive(session, generation)) prepareFollowupInBackground(session);
  }
}

function prepareFollowupInBackground(session: Session): void {
  if (!canPrompt(session) || session.inFlight || session.prepared || speechInFlight.has(session.deviceId)
    || session.preparationAttempts >= 2) return;
  const controller = new AbortController();
  const generation = session.generation;
  const afterTurnId = session.lastTurnId;
  const started = performance.now();
  session.inFlight = controller;
  session.preparationAttempts++;
  void (async () => {
    try {
      const prepared = await runVoiceWork(session.deviceId, () => voiceConversations.run<PreparedFollowup | null>(
        { deviceId: session.deviceId, channel: 'pipeline' },
        { conversationId: session.conversationId, requireExisting: true },
        async ({ messages }) => {
          if (!isCurrent(session, afterTurnId, generation)) return { value: null };
          const generated = await generateFollowup(session.deviceId, session.mode, messages);
          assertWorkActive();
          if (!isCurrent(session, afterTurnId, generation)) return { value: null };
          const preference = await getDeviceVoicePersonalization(session.deviceId);
          const tts = await synthesizeSpeech({ text: generated.text, voice: preference.ttsVoice ?? undefined, audioFormat: 'wav' });
          assertWorkActive();
          if (!isCurrent(session, afterTurnId, generation)) return { value: null };
          if (tts.status !== 'COMPLETED' || !tts.audioBase64) throw new Error('TTS_UNAVAILABLE');
          const asset = createDeviceVoiceReplyAsset({ deviceId: session.deviceId, wavBase64: tts.audioBase64 });
          return { value: { afterTurnId, text: generated.text, audioPath: asset.path, generated,
            ttsLatencyMs: tts.latencyMs ?? null, ttsCostCny: tts.costCny ?? null,
            preparationLatencyMs: Math.round(performance.now() - started) } };
        },
      ), { priority: 0, signal: controller.signal });
      if (prepared && isCurrent(session, afterTurnId, generation)) {
        session.prepared = prepared;
        session.preparationError = null;
      }
    } catch (error) {
      if (!controller.signal.aborted && isCurrent(session, afterTurnId, generation)) {
        session.preparationError = error instanceof Error && error.message === 'TTS_UNAVAILABLE'
          ? 'TTS_UNAVAILABLE' : 'GENERATION_FAILED';
        await appendLog({ type: 'ERROR', summary: 'Conversation follow-up preparation failed', payload: {
          deviceId: session.deviceId, conversationId: session.conversationId,
          error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
        } });
      }
    } finally {
      if (session.inFlight === controller) session.inFlight = null;
    }
  })().catch((error) => console.error('[companion-prepare] failed', error));
}

function recordDeliveredFollowup(session: Session, response: IdleResponse, prepared: PreparedFollowup): void {
  void appendProductionVoiceHistory({
    sessionId: session.conversationId, deviceId: session.deviceId,
    inputSource: 'DEVICE_TEXT', inputText: '[会话内静默追问]', replyText: response.replyText,
    route: 'PROACTIVE', result: 'COMPLETED', intent: null, safetyDecision: 'NO_ACTION',
    commandStatus: null, latencyMs: prepared.preparationLatencyMs, turnId: response.turnId!,
    stageLatencies: { ASR: null, LLM: prepared.generated.llmLatencyMs, TTS: prepared.ttsLatencyMs },
    costCny: prepared.generated.costIncomplete || prepared.ttsCostCny == null ? null
      : prepared.generated.llmCostCny + prepared.ttsCostCny,
    costIncomplete: prepared.generated.costIncomplete || prepared.ttsCostCny == null,
    costBreakdown: { asrCny: 0, llmCny: prepared.generated.llmCostCny, ttsCny: prepared.ttsCostCny ?? 0 },
    stageRequests: { ASR: false, LLM: prepared.generated.llmAttempted, TTS: true }, error: null,
  }).catch((error) => console.error('[companion-history] failed to persist follow-up', error));
  void appendLog({ type: 'PROACTIVE', summary: 'Conversation idle follow-up', payload: {
    deviceId: session.deviceId, conversationId: session.conversationId,
    mode: session.mode, unansweredPrompts: session.unansweredPrompts, turnId: response.turnId,
  } }).catch((error) => console.error('[companion-log] failed to persist follow-up', error));
}

function isCurrent(session: Session, afterTurnId: string, generation: number): boolean {
  return isGenerationActive(session, generation) && session.lastTurnId === afterTurnId && canPrompt(session);
}

function isGenerationActive(session: Session, generation: number): boolean {
  return sessions.get(session.conversationId) === session && session.generation === generation
    && !speechInFlight.has(session.deviceId);
}

function canPrompt(session: Session): boolean {
  // A new user reply resets this allowance. It only limits repeated prompts
  // while nobody is responding, not participation across the conversation.
  return session.eligible && session.unansweredPrompts < unansweredPromptLimit(session.mode);
}

function unansweredPromptLimit(mode: CompanionMode): number { return mode === 'COMPANION' ? 3 : 1; }

function asksForCompanion(text: string): boolean {
  return /陪我聊(?:会儿|一会儿|一会|聊天|聊)|陪我说说话/.test(text) && !/别|不要|不用|停止|结束/.test(text);
}

async function generateFollowup(deviceId: string, mode: CompanionMode, messages: ConversationMessage[]): Promise<GeneratedFollowup> {
  const lastUser = [...messages].reverse().find((message) => message.role === 'user')?.content ?? '';
  const preference = await getDeviceVoicePersonalization(deviceId);
  const topics = activeVoiceInterestTopics(preference);
  const fallback = fallbackFollowup(lastUser, topics, mode);
  const provider = await getDefaultProviderForService('LLM');
  if (!provider) return { text: fallback, llmLatencyMs: null, llmCostCny: 0, llmAttempted: false, costIncomplete: false };
  const prompt = findPrompt(await listPrompts());
  const started = performance.now();
  try {
    const result = await callModel({
      provider,
      prompt: { ...prompt, systemPrompt: `你是浴霸语音助手小东。用户刚才短暂沉默，顺着前文给一句自然的接话。优先回应用户刚说的细节。可以用短回应、轻松的观察或一个具体问句，与上一句主动接话有所区别。可以关心或打趣，不假定说话者身份，不诊断健康，不编造动态资讯或产品事实，不要求设备控制，不声称设备已执行。只输出 CHAT，不超过 60 个汉字。${mode === 'COMPANION' ? '用户愿意陪聊，可适当引入相关话题。' : '给用户留出空间，语气轻松。'}` },
      inputText: '请自然接上刚才的对话，给出一句适合语音播报的跟进。',
      deviceState: await getDeviceState(deviceId),
      history: messages.slice(-10),
      rememberedTopics: topics,
      deviceVoice: true,
      temperature: 0.7,
      maxOutputTokens: 256,
    });
    const candidate = result.aiResult.speak.trim();
    const safe = result.aiResult.resultType === 'CHAT' && candidate.length >= 4 && candidate.length <= 90 &&
      !/已(?:打开|关闭|开启|设置|执行)|正在(?:打开|关闭|开启)|确诊|患有/.test(candidate);
    return { text: safe ? candidate : fallback, llmLatencyMs: result.latencyMs,
      llmCostCny: result.usage.costCny ?? 0, llmAttempted: true, costIncomplete: result.usage.costCny === null };
  } catch (error) {
    await appendLog({ type: 'ERROR', summary: 'Conversation follow-up LLM fallback', payload: {
      deviceId, error: error instanceof Error ? error.name : 'UNKNOWN_ERROR',
    } });
  }
  return { text: fallback, llmLatencyMs: Math.round(performance.now() - started),
    llmCostCny: 0, llmAttempted: true, costIncomplete: true };
}

function fallbackFollowup(lastUser: string, topics: string[], mode: CompanionMode): string {
  if (/难过|伤心|焦虑|不开心|压力|累|疲惫/.test(lastUser)) return '听起来今天有点不容易。想说说怎么了，还是听个轻松的小故事？';
  if (/笑话|有趣|逗/.test(lastUser)) return '还想听一个不太冷的笑话吗？';
  if (/故事/.test(lastUser)) return '要不要换个轻松一点的故事？';
  if (topics.includes('天文与太空')) return '要不要接着聊聊太空？我也挺喜欢那些遥远又有趣的话题。';
  return mode === 'COMPANION' ? '我还在听。想聊聊今天有什么让你印象深刻的事吗？'
    : '要不要聊点轻松的，或者让我讲个笑话？';
}

function expireSessions(): void {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (now - session.updatedAt > MAX_SESSION_AGE_MS) {
      session.inFlight?.abort();
      sessions.delete(id);
    }
  }
}
