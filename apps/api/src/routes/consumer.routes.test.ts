import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import Fastify from 'fastify';
import { ApiError } from '../http/apiError.js';
import { voiceConversations } from '../services/conversation.service.js';

const ownerId = '8cf480cc-1033-4310-b9c2-cf13a92a8bca';
const familyId = '901062fb-ec96-421b-b1e6-2d5191d8d26e';
const commandId = 'f4500c43-cfad-42f6-98d1-8838df915405';
const replace = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports });
let commandCalls: Record<string, unknown>[] = [];
let aiCalls: Record<string, unknown>[] = [];
let proactiveWrites = 0;

replace('../repositories/system.repository.js', {
  getDeviceProfile: async (deviceId: string) => ({ id: deviceId, name: 'Sample', model: 'DX-01', status: 'ONLINE' }),
});
replace('../repositories/consumer.repository.js', {
  claimConsumerDevice: async () => ({ role: 'OWNER' }),
  createConsumerInvitation: async () => ({ code: 'invite-code-123456789012345', expiresAt: '2026-11-23T10:00:00Z' }),
  defaultConsumerProactiveSettings: () => ({ enabled: true, mode: 'RELAXED', minIntervalMinutes: 10,
    quietHours: { enabled: true, start: '22:00', end: '07:00' }, updatedAt: '2026-11-23T00:00:00Z' }),
  getConsumerDeviceProactiveSettings: async () => null,
  getConsumerMembership: async (userId: string, deviceId: string) => deviceId === 'DX-001' && [ownerId, familyId].includes(userId)
    ? { deviceId, userId, role: userId === ownerId ? 'OWNER' : 'MEMBER', joinedAt: '2026-11-23T00:00:00Z' } : null,
  leaveConsumerFamily: async () => undefined,
  listConsumerDeviceMembers: async () => [],
  listConsumerMemberships: async () => [],
  getConsumerUser: async () => ({ displayName: '测试家人' }),
  redeemConsumerInvitation: async () => ({ deviceId: 'DX-001', role: 'MEMBER' }),
  removeConsumerFamilyMember: async () => undefined,
  resolveConsumerClaimScene: async (scene: string) => scene === 'claim-ticket-012345678901' ? 'DX-001' :
    Promise.reject(new ApiError(403, 'INVALID_CLAIM_CODE', '认领码无效或已使用')),
  saveConsumerDeviceProactiveSettings: async (_userId: string, _deviceId: string, settings: unknown) => { proactiveWrites++; return settings; },
  setConsumerDisplayName: async (_userId: string, displayName: string) => ({ id: ownerId, displayName }),
});
replace('../services/consumerAuth.service.js', {
  authenticateConsumerRequest: async (authorization: string | undefined) => {
    if (authorization === 'Bearer owner') return { id: ownerId };
    if (authorization === 'Bearer family') return { id: familyId };
    if (authorization === 'Bearer stranger') return { id: '23e12522-ebac-47ea-9bfc-41a3c7254b50' };
    throw new ApiError(401, 'AUTH_REQUIRED', 'Unauthorized');
  },
  loginConsumerWithWeChat: async () => ({ token: 'token' }),
  loginDevelopmentConsumer: async () => ({ token: 'dev-token' }),
});
replace('../services/deviceRegistry.service.js', {
  getDevice: async (id: string) => ({ id, name: 'Sample', model: 'DX-01', protocol: 'MQTT' }),
  listCommandsForDevice: async () => [{ id: commandId, deviceId: 'DX-001', intent: 'LIGHT_ON',
    status: 'APPLIED', slots: { delivery: 'consumer', consumerUserId: ownerId }, completedAt: '2026-11-23T00:00:00Z',
    createdAt: '2026-11-23T00:00:00Z' }],
});
replace('../services/operationsDevice.service.js', {
  getOperationsDeviceStatus: async () => ({
    device: { id: 'DX-001', name: 'Sample', model: 'DX-01' }, state: { activeModes: [] },
    connection: { status: 'ONLINE', protocol: 'MQTT', canSendCommand: true,
      commandCapabilities: { LIGHT_ON: true, LIGHT_OFF: true, HEAT_WEAK_ON: true } },
  }),
  issueOperationsDeviceCommand: async (input: Record<string, unknown>) => {
    commandCalls.push(input); return { command: { id: commandId, status: 'QUEUED' }, published: true, execution: 'PENDING_DEVICE_RESULT' };
  },
});
replace('../services/provider.service.js', { getDefaultProviderForService: async () => ({ id: 'llm' }) });
 replace('../services/voice.service.js', { handleVoiceTurn: async (input: Record<string, unknown>, context?: { history?: unknown[] }) => {
  aiCalls.push({ ...input, history: context?.history ?? [] }); return { replyText: input.text === '打开照明' ? '已经帮你打开照明' : '你好',
    aiResult: { resultType: input.text === '打开照明' ? 'DEVICE_CONTROL' : 'CHAT' }, commandRecord: null };
} });
replace('../services/knowledge.service.js', { answerKnowledgeQuestion: async () => ({ answer: '资料答案', route: 'FAQ', hits: [] }) });
replace('../services/proactive.service.js', { getProactiveSettings: async () => ({ enabled: true, minIntervalMinutes: 10 }) });
let quotaCalls: string[] = [];
replace('../services/consumerAiQuota.service.js', { withConsumerAiQuota: async (userId: string, deviceId: string, work: () => Promise<unknown>) => {
  quotaCalls.push(`${userId}:${deviceId}`); return work();
} });
const { registerConsumerRoutes } = await import('./consumer.routes.js');

test('consumer routes reject strangers and keep member settings owner-only', async () => {
  const server = Fastify();
  await server.register(registerConsumerRoutes);
  try {
    const path = '/api/consumer/v1/devices/DX-001';
    const stranger = await server.inject({ method: 'GET', url: `${path}/state`, headers: { authorization: 'Bearer stranger' } });
    assert.equal(stranger.statusCode, 404);
    const owner = await server.inject({ method: 'GET', url: `${path}/state`, headers: { authorization: 'Bearer owner' } });
    assert.equal(owner.statusCode, 200, owner.body);
    assert.equal(owner.json().device.role, 'OWNER');
    assert.equal(owner.json().connection.commandCapabilities.HEAT_WEAK_ON, undefined);
    const settings = await server.inject({ method: 'GET', url: `${path}/proactive`, headers: { authorization: 'Bearer family' } });
    assert.equal(settings.json().effectiveMinIntervalMinutes, 10);
    const family = await server.inject({ method: 'PATCH', url: `${path}/proactive`,
      headers: { authorization: 'Bearer family' }, payload: { enabled: false } });
    assert.equal(family.statusCode, 403);
    assert.equal(proactiveWrites, 0);
    const tooFrequent = await server.inject({ method: 'PATCH', url: `${path}/proactive`,
      headers: { authorization: 'Bearer owner' }, payload: { minIntervalMinutes: 5 } });
    assert.equal(tooFrequent.statusCode, 422);
    const invited = await server.inject({ method: 'POST', url: `${path}/invitations`, headers: { authorization: 'Bearer family' } });
    assert.equal(invited.statusCode, 403);
  } finally { await server.close(); }
});

test('consumer AI context is isolated by authenticated family member', async () => {
  voiceConversations.reset({ deviceId: 'DX-001', channel: 'consumer', userId: familyId });
  voiceConversations.reset({ deviceId: 'DX-001', channel: 'consumer', userId: ownerId });
  const server = Fastify();
  await server.register(registerConsumerRoutes);
  try {
    aiCalls = [];
    const path = '/api/consumer/v1/devices/DX-001/ai/turn';
    const first = await server.inject({ method: 'POST', url: path,
      headers: { authorization: 'Bearer family' }, payload: { text: '我喜欢太空' } });
    assert.equal(first.statusCode, 200, first.body);
    assert.ok(first.json().conversationId);
    const second = await server.inject({ method: 'POST', url: path,
      headers: { authorization: 'Bearer family' }, payload: { text: '你还记得吗' } });
    assert.equal(second.statusCode, 200, second.body);
    assert.equal((aiCalls[0].history as unknown[]).length, 0);
    assert.equal((aiCalls[1].history as unknown[]).length, 2);
    const owner = await server.inject({ method: 'POST', url: path,
      headers: { authorization: 'Bearer owner' }, payload: { text: '你还记得吗' } });
    assert.equal(owner.statusCode, 200, owner.body);
    assert.equal((aiCalls[2].history as unknown[]).length, 0);
  } finally { await server.close(); }
});

test('short WeChat scene previews and claims without leaking the ticket', async () => {
  const server = Fastify();
  await server.register(registerConsumerRoutes);
  try {
    const url = '/api/consumer/v1/devices/claim/preview';
    const scene = 'claim-ticket-012345678901';
    const unauthorized = await server.inject({ method: 'POST', url, payload: { scene } });
    assert.equal(unauthorized.statusCode, 401);
    const preview = await server.inject({ method: 'POST', url, headers: { authorization: 'Bearer owner' }, payload: { scene } });
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.json().deviceId, 'DX-001');
    assert.equal(preview.body.includes(scene), false);
    const claimed = await server.inject({ method: 'POST', url: '/api/consumer/v1/devices/claim',
      headers: { authorization: 'Bearer owner' }, payload: { scene } });
    assert.equal(claimed.statusCode, 200, claimed.body);
    assert.equal(claimed.json().role, 'OWNER');
    const invalid = await server.inject({ method: 'POST', url, headers: { authorization: 'Bearer owner' },
      payload: { scene: 'invalid-ticket-01234567890' } });
    assert.equal(invalid.statusCode, 403);
  } finally { await server.close(); }
});

test('AI is text-only, heat commands are rejected, and command status is private to its requester', async () => {
  const server = Fastify();
  await server.register(registerConsumerRoutes);
  try {
    commandCalls = [];
    aiCalls = [];
    quotaCalls = [];
    const path = '/api/consumer/v1/devices/DX-001';
    const ai = await server.inject({ method: 'POST', url: `${path}/ai/turn`,
      headers: { authorization: 'Bearer family' }, payload: { text: '今天好吗' } });
    assert.equal(ai.statusCode, 200, ai.body);
    assert.equal(ai.json().replyText, '你好');
    assert.equal(aiCalls[0].applyToDevice, false);
    assert.equal(aiCalls[0].sessionId, undefined);
    const controlText = await server.inject({ method: 'POST', url: `${path}/ai/turn`,
      headers: { authorization: 'Bearer family' }, payload: { text: '打开照明' } });
    assert.equal(controlText.statusCode, 200, controlText.body);
    assert.match(controlText.json().replyText, /没有操作浴霸/);
    assert.equal(controlText.json().actionExecuted, false);
    const help = await server.inject({ method: 'POST', url: `${path}/help/ask`,
      headers: { authorization: 'Bearer family' }, payload: { question: '如何使用' } });
    assert.equal(help.statusCode, 200, help.body);
    assert.deepEqual(quotaCalls, Array(3).fill(`${familyId}:DX-001`));
    const heat = await server.inject({ method: 'POST', url: `${path}/commands`,
      headers: { authorization: 'Bearer owner' }, payload: { intent: 'HEAT_WEAK_ON' } });
    assert.notEqual(heat.statusCode, 200);
    assert.equal(commandCalls.length, 0);
    const light = await server.inject({ method: 'POST', url: `${path}/commands`,
      headers: { authorization: 'Bearer owner' }, payload: { intent: 'LIGHT_ON' } });
    assert.equal(light.statusCode, 200, light.body);
    assert.equal(commandCalls[0].source, 'consumer');
    assert.equal(commandCalls[0].consumerUserId, ownerId);
    const ownerPoll = await server.inject({ method: 'GET', url: `${path}/commands/${commandId}`, headers: { authorization: 'Bearer owner' } });
    assert.equal(ownerPoll.statusCode, 200, ownerPoll.body);
    const familyPoll = await server.inject({ method: 'GET', url: `${path}/commands/${commandId}`, headers: { authorization: 'Bearer family' } });
    assert.equal(familyPoll.statusCode, 404);
  } finally { await server.close(); }
});
