import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ApiError } from '../http/apiError.js';
import { getDeviceProfile } from '../repositories/system.repository.js';
import {
  claimConsumerDevice, createConsumerInvitation, defaultConsumerProactiveSettings,
  getConsumerDeviceProactiveSettings, getConsumerMembership, leaveConsumerFamily,
  getConsumerUser,
  listConsumerDeviceMembers, listConsumerMemberships, redeemConsumerInvitation,
  removeConsumerFamilyMember, saveConsumerDeviceProactiveSettings,
  setConsumerDisplayName, resolveConsumerClaimScene,
} from '../repositories/consumer.repository.js';
import {
  authenticateConsumerRequest, loginConsumerWithWeChat, loginDevelopmentConsumer,
} from '../services/consumerAuth.service.js';
import { getDevice } from '../services/deviceRegistry.service.js';
import { getOperationsDeviceStatus, issueOperationsDeviceCommand } from '../services/operationsDevice.service.js';
import { listCommandsForDevice } from '../services/deviceRegistry.service.js';
import { getDefaultProviderForService } from '../services/provider.service.js';
import { handleVoiceTurn } from '../services/voice.service.js';
import { answerKnowledgeQuestion } from '../services/knowledge.service.js';
import { getProactiveSettings } from '../services/proactive.service.js';
import { withConsumerAiQuota } from '../services/consumerAiQuota.service.js';
import { voiceConversations } from '../services/conversation.service.js';

const DeviceParams = z.object({ deviceId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) });
const MemberParams = DeviceParams.extend({ userId: z.string().uuid() });
const CommandParams = DeviceParams.extend({ commandId: z.string().uuid() });
const ClaimTicket = z.string().regex(/^[A-Za-z0-9_-]{20,32}$/);
const ConsumerCommandIntents = [
  'LIGHT_ON', 'LIGHT_OFF', 'VENTILATION_ON', 'VENTILATION_OFF',
  'FAN_ON', 'FAN_OFF', 'SWING_ON', 'SWING_OFF', 'STANDBY', 'SET_TIMER',
] as const;
const CommandInput = z.object({
  intent: z.enum(ConsumerCommandIntents),
  slots: z.object({ durationMinutes: z.number().int().min(1).max(120) }).strict().optional(),
}).strict().superRefine((value, context) => {
  if (value.intent === 'SET_TIMER' && value.slots?.durationMinutes === undefined) {
    context.addIssue({ code: 'custom', path: ['slots'], message: '请设置定时分钟数' });
  }
  if (value.intent !== 'SET_TIMER' && value.slots !== undefined) {
    context.addIssue({ code: 'custom', path: ['slots'], message: '该操作不接受额外参数' });
  }
});
const ProactivePatch = z.object({
  enabled: z.boolean().optional(),
  mode: z.enum(['PRACTICAL', 'RELAXED', 'QUIET']).optional(),
  minIntervalMinutes: z.number().int().min(5).max(120).optional(),
  quietHours: z.object({
    enabled: z.boolean().optional(),
    start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
    end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  }).strict().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, '请至少修改一项设置');

async function requireUser(request: FastifyRequest) {
  return authenticateConsumerRequest(request.headers.authorization);
}

async function requireMembership(request: FastifyRequest, deviceId: string, ownerOnly = false) {
  const user = await requireUser(request);
  const membership = await getConsumerMembership(user.id, deviceId);
  if (!membership) throw new ApiError(404, 'DEVICE_NOT_FOUND', '没有找到已绑定的设备');
  if (ownerOnly && membership.role !== 'OWNER') throw new ApiError(403, 'OWNER_REQUIRED', '只有设备主人可以执行此操作');
  return { user, membership };
}

export async function registerConsumerRoutes(server: FastifyInstance): Promise<void> {
  server.post('/api/consumer/v1/auth/wechat', async (request, reply) => {
    const { code } = z.object({ code: z.string().trim().min(1).max(256) }).strict().parse(request.body);
    reply.header('Cache-Control', 'no-store');
    return loginConsumerWithWeChat(code);
  });

  server.post('/api/consumer/v1/auth/dev', async (request, reply) => {
    const { devUserId } = z.object({ devUserId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }).strict().parse(request.body);
    reply.header('Cache-Control', 'no-store');
    return loginDevelopmentConsumer(devUserId);
  });

  server.get('/api/consumer/v1/me', async (request, reply) => {
    const user = await requireUser(request);
    const memberships = await listConsumerMemberships(user.id);
    reply.header('Cache-Control', 'no-store');
    const profile = await getConsumerUser(user.id);
    return { user: { id: user.id, displayName: profile?.displayName ?? '家人' }, deviceCount: memberships.length };
  });

  server.patch('/api/consumer/v1/me', async (request, reply) => {
    const user = await requireUser(request);
    const { displayName } = z.object({ displayName: z.string().trim().min(1).max(24) }).strict().parse(request.body);
    const profile = await setConsumerDisplayName(user.id, displayName);
    reply.header('Cache-Control', 'no-store');
    return { user: { id: profile.id, displayName: profile.displayName } };
  });

  server.get('/api/consumer/v1/devices', async (request, reply) => {
    const user = await requireUser(request);
    const memberships = await listConsumerMemberships(user.id);
    const items = await Promise.all(memberships.map(async (member) => {
      const device = await getDeviceProfile(member.deviceId);
      return device ? { deviceId: device.id, name: device.name, model: device.model,
        status: device.status, role: member.role, joinedAt: member.joinedAt } : null;
    }));
    reply.header('Cache-Control', 'no-store');
    return { items: items.filter((item) => item !== null) };
  });

  server.post('/api/consumer/v1/devices/claim/preview', async (request, reply) => {
    await requireUser(request);
    const { scene } = z.object({ scene: ClaimTicket }).strict().parse(request.body);
    const deviceId = await resolveConsumerClaimScene(scene);
    const device = await getDevice(deviceId);
    if (device.protocol === 'SIMULATOR') throw new ApiError(403, 'SIMULATOR_CLAIM_FORBIDDEN', '模拟设备不能被家庭认领');
    reply.header('Cache-Control', 'no-store');
    return { deviceId, name: device.name, model: device.model };
  });

  server.post('/api/consumer/v1/devices/claim', async (request, reply) => {
    const user = await requireUser(request);
    const claim = z.union([
      z.object({ scene: ClaimTicket }).strict(),
      z.object({ deviceId: DeviceParams.shape.deviceId, claimCode: z.string().regex(/^[A-Za-z0-9_-]{20,64}$/) }).strict(),
    ]).parse(request.body);
    const deviceId = 'scene' in claim ? await resolveConsumerClaimScene(claim.scene) : claim.deviceId;
    const claimCode = 'scene' in claim ? claim.scene : claim.claimCode;
    const device = await getDevice(deviceId);
    if (device.protocol === 'SIMULATOR') throw new ApiError(403, 'SIMULATOR_CLAIM_FORBIDDEN', '模拟设备不能被家庭认领');
    const membership = await claimConsumerDevice(user.id, deviceId, claimCode);
    reply.header('Cache-Control', 'no-store');
    return { deviceId, role: membership.role };
  });

  server.get('/api/consumer/v1/devices/:deviceId/state', async (request, reply) => {
    const { deviceId } = DeviceParams.parse(request.params);
    const { membership } = await requireMembership(request, deviceId);
    const diagnostics = await getOperationsDeviceStatus(deviceId);
    const safeCapabilities = Object.fromEntries(ConsumerCommandIntents.map((intent) =>
      [intent, diagnostics.connection.commandCapabilities[intent] === true]));
    reply.header('Cache-Control', 'no-store');
    return {
      device: { id: diagnostics.device.id, name: diagnostics.device.name, model: diagnostics.device.model, role: membership.role },
      state: diagnostics.state,
      connection: { status: diagnostics.connection.status, protocol: diagnostics.connection.protocol,
        canSendCommand: diagnostics.connection.canSendCommand && Object.values(safeCapabilities).some(Boolean),
        commandCapabilities: safeCapabilities },
    };
  });

  server.post('/api/consumer/v1/devices/:deviceId/commands', async (request, reply) => {
    const { deviceId } = DeviceParams.parse(request.params);
    const { user } = await requireMembership(request, deviceId);
    const body = CommandInput.parse(request.body);
    const result = await issueOperationsDeviceCommand({ deviceId, intent: body.intent, slots: body.slots,
      source: 'consumer', consumerUserId: user.id, operator: `consumer:${user.id}` });
    reply.header('Cache-Control', 'no-store');
    return { commandId: result.command.id, status: result.command.status,
      published: result.published, execution: result.execution };
  });

  server.get('/api/consumer/v1/devices/:deviceId/commands/:commandId', async (request, reply) => {
    const { deviceId, commandId } = CommandParams.parse(request.params);
    const { user } = await requireMembership(request, deviceId);
    const command = (await listCommandsForDevice(deviceId)).find((item) => item.id === commandId &&
      item.slots.delivery === 'consumer' && item.slots.consumerUserId === user.id);
    if (!command) throw new ApiError(404, 'COMMAND_NOT_FOUND', '没有找到该操作记录');
    reply.header('Cache-Control', 'no-store');
    return { commandId: command.id, status: command.status, intent: command.intent,
      completedAt: command.completedAt, createdAt: command.createdAt };
  });

  server.post('/api/consumer/v1/devices/:deviceId/ai/turn', async (request, reply) => {
    const { deviceId } = DeviceParams.parse(request.params);
    const { user } = await requireMembership(request, deviceId);
    const { text, conversationId } = z.object({ text: z.string().trim().min(1).max(2000), conversationId: z.string().uuid().optional() }).strict().parse(request.body);
    const provider = await getDefaultProviderForService('LLM');
    if (!provider) throw new ApiError(503, 'LLM_UNAVAILABLE', 'AI 对话暂不可用');
    const result = await withConsumerAiQuota(user.id, deviceId, () => voiceConversations.run(
      { deviceId, channel: 'consumer', userId: user.id },
      { conversationId, resumeLatest: !conversationId },
      async (context) => {
        const turn = await handleVoiceTurn(
          { deviceId, providerId: provider.id, text, applyToDevice: false },
          { history: context.messages },
        );
        return {
          value: { ...turn, conversationId: context.id },
          turn: { text, aiResult: turn.aiResult, replyText: turn.replyText, executionStatus: 'NOT_EXECUTED' },
          end: /^(再见|拜拜|晚安|结束对话|退出对话)[，。！？!?\s]*$/u.test(text.trim()),
        };
      },
    ));
    reply.header('Cache-Control', 'no-store');
    if (result.aiResult.resultType === 'DEVICE_CONTROL') {
      return { replyText: '这条文字消息没有操作浴霸。请到控制页选择对应功能。', actionExecuted: false, conversationId: result.conversationId };
    }
    return { replyText: result.replyText, actionExecuted: false, conversationId: result.conversationId };
  });

  server.post('/api/consumer/v1/devices/:deviceId/help/ask', async (request, reply) => {
    const { deviceId } = DeviceParams.parse(request.params);
    const { user } = await requireMembership(request, deviceId);
    const device = await getDevice(deviceId);
    const { question } = z.object({ question: z.string().trim().min(1).max(1000) }).strict().parse(request.body);
    const result = await withConsumerAiQuota(user.id, deviceId, () => answerKnowledgeQuestion({ question, model: device.model }));
    reply.header('Cache-Control', 'no-store');
    return { answer: result.answer, route: result.route, hits: result.hits.map(({ title, snippet }) => ({ title, snippet })) };
  });

  server.get('/api/consumer/v1/devices/:deviceId/proactive', async (request, reply) => {
    const { deviceId } = DeviceParams.parse(request.params);
    await requireMembership(request, deviceId);
    const settings = await getConsumerDeviceProactiveSettings(deviceId) ?? defaultConsumerProactiveSettings();
    const globalSettings = await getProactiveSettings();
    reply.header('Cache-Control', 'no-store');
    return { ...settings, effectiveEnabled: settings.enabled && globalSettings.enabled,
      effectiveMinIntervalMinutes: Math.max(settings.minIntervalMinutes, globalSettings.minIntervalMinutes) };
  });

  server.patch('/api/consumer/v1/devices/:deviceId/proactive', async (request, reply) => {
    const { deviceId } = DeviceParams.parse(request.params);
    const { user } = await requireMembership(request, deviceId, true);
    const patch = ProactivePatch.parse(request.body);
    const globalSettings = await getProactiveSettings();
    if (patch.minIntervalMinutes !== undefined && patch.minIntervalMinutes < globalSettings.minIntervalMinutes) {
      throw new ApiError(422, 'PROACTIVE_INTERVAL_TOO_SHORT', `主动沟通间隔不得低于 ${globalSettings.minIntervalMinutes} 分钟`);
    }
    const current = await getConsumerDeviceProactiveSettings(deviceId) ?? defaultConsumerProactiveSettings();
    const settings = await saveConsumerDeviceProactiveSettings(user.id, deviceId, {
      ...current, ...patch, quietHours: { ...current.quietHours, ...patch.quietHours }, updatedAt: new Date().toISOString(),
    });
    reply.header('Cache-Control', 'no-store');
    return { ...settings, effectiveEnabled: settings.enabled && globalSettings.enabled,
      effectiveMinIntervalMinutes: Math.max(settings.minIntervalMinutes, globalSettings.minIntervalMinutes) };
  });

  server.get('/api/consumer/v1/devices/:deviceId/members', async (request, reply) => {
    const { deviceId } = DeviceParams.parse(request.params);
    await requireMembership(request, deviceId);
    const members = await listConsumerDeviceMembers(deviceId);
    reply.header('Cache-Control', 'no-store');
    return { items: members.map(({ userId, displayName, role, joinedAt }) => ({ userId, displayName, role, joinedAt })) };
  });

  server.post('/api/consumer/v1/devices/:deviceId/invitations', async (request, reply) => {
    const { deviceId } = DeviceParams.parse(request.params);
    const { user } = await requireMembership(request, deviceId, true);
    const invitation = await createConsumerInvitation(user.id, deviceId);
    reply.header('Cache-Control', 'no-store');
    return invitation;
  });

  server.post('/api/consumer/v1/invitations/redeem', async (request, reply) => {
    const user = await requireUser(request);
    const { code } = z.object({ code: z.string().regex(/^[A-Za-z0-9_-]{20,64}$/) }).strict().parse(request.body);
    const membership = await redeemConsumerInvitation(user.id, code);
    reply.header('Cache-Control', 'no-store');
    return { deviceId: membership.deviceId, role: membership.role };
  });

  server.delete('/api/consumer/v1/devices/:deviceId/members/:userId', async (request, reply) => {
    const { deviceId, userId } = MemberParams.parse(request.params);
    const owner = await requireMembership(request, deviceId, true);
    await removeConsumerFamilyMember(owner.user.id, deviceId, userId);
    reply.header('Cache-Control', 'no-store');
    return { removed: true };
  });

  server.delete('/api/consumer/v1/devices/:deviceId/membership', async (request, reply) => {
    const { deviceId } = DeviceParams.parse(request.params);
    const { user, membership } = await requireMembership(request, deviceId);
    if (membership.role !== 'MEMBER') throw new ApiError(403, 'OWNER_CANNOT_LEAVE', '设备主人需先移交或解绑设备');
    await leaveConsumerFamily(user.id, deviceId);
    reply.header('Cache-Control', 'no-store');
    return { removed: true };
  });
}
