import { VoiceReplyStyleSchema } from '@dongxin/shared';
import { z } from 'zod';
import { readJsonFile, updateJsonFile } from '../storage.js';

const FILE_NAME = 'device-voice-personalization.json';
const DeviceIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const ReplyStyleSchema = VoiceReplyStyleSchema;
export const VoicePreferencePatchSchema = z.object({
  ttsVoice: z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/).nullable().optional(),
  replyStyle: ReplyStyleSchema.optional(),
  memoryEnabled: z.boolean().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, 'At least one preference is required');

const TopicSchema = z.object({ topic: z.string().max(30), updatedAt: z.string().datetime() });
const StoredPreferenceSchema = z.object({
  ttsVoice: z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/).nullable().default(null),
  replyStyle: ReplyStyleSchema.default('LIVELY'),
  memoryEnabled: z.boolean().default(true),
  topics: z.array(TopicSchema).max(5).default([]),
});
const StoreSchema = z.record(DeviceIdSchema, StoredPreferenceSchema);
type StoredPreference = z.infer<typeof StoredPreferenceSchema>;

const defaultPreference = (): StoredPreference => StoredPreferenceSchema.parse({});

export async function getDeviceVoicePersonalization(deviceId: string) {
  DeviceIdSchema.parse(deviceId);
  const store = StoreSchema.parse(await readJsonFile(FILE_NAME, {}));
  return { deviceId, ...(store[deviceId] ?? defaultPreference()) };
}

export async function patchDeviceVoicePersonalization(deviceId: string, patch: unknown) {
  DeviceIdSchema.parse(deviceId);
  const changes = VoicePreferencePatchSchema.parse(patch);
  return updateJsonFile(FILE_NAME, {}, (raw) => {
    const store = StoreSchema.parse(raw);
    const next = StoredPreferenceSchema.parse({ ...defaultPreference(), ...store[deviceId], ...changes });
    return { value: { ...store, [deviceId]: next }, result: { deviceId, ...next } };
  });
}

export async function clearDeviceVoiceMemory(deviceId: string) {
  DeviceIdSchema.parse(deviceId);
  return updateJsonFile(FILE_NAME, {}, (raw) => {
    const store = StoreSchema.parse(raw);
    const next = StoredPreferenceSchema.parse({ ...defaultPreference(), ...store[deviceId], topics: [] });
    return { value: { ...store, [deviceId]: next }, result: { deviceId, memoryEnabled: next.memoryEnabled, topics: next.topics } };
  });
}

const INTEREST_TOPICS = [
  { topic: '天文与太空', pattern: /天体|太空|宇宙|星球|星空|行星|航天|火星|月球|天文/ },
  { topic: '科学', pattern: /科学|物理|化学|科普|实验/ },
  { topic: '音乐', pattern: /音乐|歌曲|唱歌|乐器|演奏/ },
  { topic: '阅读', pattern: /阅读|读书|小说|文学|诗歌/ },
  { topic: '运动', pattern: /运动|健身|跑步|游泳|球赛/ },
  { topic: '旅行', pattern: /旅行|旅游|风景|城市|景点/ },
] as const;
const MEMORY_TTL_MS = 30 * 24 * 60 * 60_000;

export async function rememberDeviceVoiceInterest(deviceId: string, transcript: string) {
  DeviceIdSchema.parse(deviceId);
  if (/不想聊|不要聊|不喜欢|没兴趣|别提/.test(transcript)) return;
  const matches = INTEREST_TOPICS.filter((item) => item.pattern.test(transcript));
  if (!matches.length) return;
  await updateJsonFile(FILE_NAME, {}, (raw) => {
    const store = StoreSchema.parse(raw);
    const current = store[deviceId] ?? defaultPreference();
    if (!current.memoryEnabled) return { value: store, result: undefined };
    const now = new Date();
    const topics = current.topics.filter((item) =>
      now.getTime() - Date.parse(item.updatedAt) < MEMORY_TTL_MS && !matches.some((match) => match.topic === item.topic));
    topics.push(...matches.map(({ topic }) => ({ topic, updatedAt: now.toISOString() })));
    const next = { ...current, topics: topics.slice(-5) };
    return { value: { ...store, [deviceId]: next }, result: undefined };
  });
}

export function activeVoiceInterestTopics(preference: StoredPreference): string[] {
  if (!preference.memoryEnabled) return [];
  return preference.topics
    .filter((item) => Date.now() - Date.parse(item.updatedAt) < MEMORY_TTL_MS)
    .map((item) => item.topic);
}
