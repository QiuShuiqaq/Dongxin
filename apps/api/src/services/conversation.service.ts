import { randomUUID } from 'node:crypto';
import type { AiResult } from '@dongxin/shared';
import { ApiError } from '../http/apiError.js';

export interface ConversationMessage {
  role: 'user' | 'assistant';
  content: string;
}

export type ConversationChannel = 'pipeline' | 'pipeline-test' | 'llm-test' | 'consumer';
/** A user id is required for consumer conversations so family members never share context. */
export interface ConversationScope { deviceId: string; channel: ConversationChannel; userId?: string }
type Scope = ConversationScope;
interface Conversation extends Scope {
  id: string;
  updatedAt: number;
  messages: ConversationMessage[];
  queue: Promise<unknown>;
  closed: boolean;
}

function sameScope(a: Scope, b: Scope): boolean {
  return a.deviceId === b.deviceId && a.channel === b.channel && a.userId === b.userId;
}

export interface ConversationTurn {
  text: string;
  aiResult: AiResult;
  replyText: string;
  executionStatus?: string;
}

// Temporary context only. Audio and API credentials are never stored here.
// Replace this store with Redis when deploying multiple API processes.
export class ConversationStore {
  private readonly sessions = new Map<string, Conversation>();
  constructor(
    private readonly now = Date.now,
    private readonly ttlMs = 5 * 60_000,
    private readonly maxSessions = 1000,
  ) {}

  async run<T>(
    scope: Scope,
    options: { conversationId?: string; resumeLatest?: boolean; requireExisting?: boolean },
    operation: (context: { id: string; messages: ConversationMessage[] }) => Promise<{
      value: T;
      turn?: ConversationTurn;
      assistantReply?: string;
      end?: boolean;
    }>,
  ): Promise<T> {
    this.expire();
    let session = options.conversationId ? this.sessions.get(options.conversationId) : undefined;
    if (session && !sameScope(session, scope)) {
      throw new ApiError(409, 'CONVERSATION_SCOPE_MISMATCH', '该会话不属于当前设备或测试类型');
    }
    if (!session && !options.conversationId && options.resumeLatest) {
      session = [...this.sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt).find((item) =>
        sameScope(item, scope) && !item.closed,
      );
    }
    if (!session && options.requireExisting) {
      throw new ApiError(409, 'CONVERSATION_NOT_FOUND', '会话已结束，请重新唤醒');
    }
    if (!session) {
      if (this.sessions.size >= this.maxSessions) {
        const oldest = [...this.sessions.values()].sort((a, b) => a.updatedAt - b.updatedAt)[0];
        this.close(oldest);
      }
      session = { ...scope, id: randomUUID(), updatedAt: this.now(), messages: [], queue: Promise.resolve(), closed: false };
      this.sessions.set(session.id, session);
    }
    const current = session;
    current.updatedAt = this.now();
    const task = current.queue.then(async () => {
      if (current.closed) throw new ApiError(409, 'CONVERSATION_CLOSED', '会话已结束，请重新发起测试');
      const result = await operation({ id: current.id, messages: current.messages.map((item) => ({ ...item })) });
      if (!current.closed && result.turn) {
        const turn = result.turn;
        current.messages.push(
          { role: 'user', content: turn.text.slice(0, 2000) },
          { role: 'assistant', content: JSON.stringify({ ...turn.aiResult, speak: turn.replyText.slice(0, 1200), executionStatus: turn.executionStatus ?? 'NOT_EXECUTED' }) },
        );
        trimMessages(current.messages);
        current.updatedAt = this.now();
      }
      if (!current.closed && result.assistantReply) {
        current.messages.push({ role: 'assistant', content: JSON.stringify({
          resultType: 'CHAT', intent: null, speak: result.assistantReply.slice(0, 1200),
          executionStatus: 'NOT_EXECUTED', proactive: true,
        }) });
        trimMessages(current.messages);
        current.updatedAt = this.now();
      }
      if (result.end) this.close(current);
      return result.value;
    });
    current.queue = task.catch(() => undefined);
    return task;
  }

  reset(scope: Scope): void {
    for (const session of this.sessions.values()) {
      // A scope without userId is an administrative reset for that device/channel.
      if (session.deviceId === scope.deviceId && session.channel === scope.channel &&
          (scope.userId === undefined || session.userId === scope.userId)) this.close(session);
    }
  }

  snapshot(scope: Scope, conversationId: string): { messages: ConversationMessage[]; updatedAt: number } | null {
    this.expire();
    const session = this.sessions.get(conversationId);
    if (!session || session.closed || !sameScope(session, scope)) return null;
    return { messages: session.messages.map((item) => ({ ...item })), updatedAt: session.updatedAt };
  }

  private expire(): void {
    for (const session of this.sessions.values()) {
      if (this.now() - session.updatedAt >= this.ttlMs) this.close(session);
    }
  }

  private close(session: Conversation): void {
    session.closed = true;
    this.sessions.delete(session.id);
  }
}

function trimMessages(messages: ConversationMessage[]): void {
  while (messages.length > 24 || messages.reduce((sum, item) => sum + item.content.length, 0) > 12_000) {
    messages.splice(0, messages[0]?.role === 'user' && messages[1]?.role === 'assistant' ? 2 : 1);
  }
}

export const voiceConversations = new ConversationStore();

export function asksForVoiceQuiet(text: string): boolean {
  const normalized = text.replace(/[，。！？、,.!?\s]/g, '');
  return /^(?:小东)?(?:请|麻烦你)?(?:(?:我想|让我)?(?:先)?安静(?:点|一点|一会儿?|一下)|(?:先)?(?:别|不要|不用|停止)(?:再)?(?:主动)?(?:陪我)?(?:聊(?:天|了)?|说话|说了|搭话|播报))(?:吧|好吗|可以吗|谢谢)?$/.test(normalized);
}

export function isConversationEnd(text: string): boolean {
  return /^(再见|拜拜|晚安|结束对话|结束会话|退出对话|不用了)[，。！？!?,\s]*$/.test(text.trim());
}
