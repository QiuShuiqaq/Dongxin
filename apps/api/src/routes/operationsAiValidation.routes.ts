import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ApiError } from '../http/apiError.js';
import {
  addAsrDatasetItem,
  cancelBatchTest,
  createAsrDataset,
  deleteAsrDataset,
  deleteBatchTestRun,
  exportBatchTestRun,
  getBatchTestRun,
  getTestArtifact,
  listAsrDatasets,
  listBatchTestRuns,
  retryFailedBatchTest,
  startBatchTest,
} from '../services/aiTesting.service.js';
import { requireOperationsRole } from '../services/operationsAuth.service.js';
import { listTestSetSummaries } from '../services/testSet.service.js';
import { runLlmModuleTest, runVoicePipeline } from '../services/voicePipeline.service.js';
import { appendLog } from '../services/log.service.js';
import { voiceConversations } from '../services/conversation.service.js';
import { runVoiceWork } from '../runtime/workload.js';
import { synthesizeSpeech } from '../services/speech.service.js';
import { getDevice } from '../services/deviceRegistry.service.js';

const previewSchema = z.object({
  text: z.string().trim().min(1).max(500),
  providerId: z.string().min(1),
  deviceId: z.string().min(1).optional(),
  mode: z.enum(['PIPELINE', 'LLM']).default('PIPELINE'),
});
const companionPreviewSchema = z.discriminatedUnion('step', [
  z.object({ step: z.literal('ENTER'), deviceId: z.string().trim().min(1).max(128) }).strict(),
  z.object({ step: z.literal('REPLY'), deviceId: z.string().trim().min(1).max(128),
    conversationId: z.string().uuid(), text: z.string().trim().min(1).max(500) }).strict(),
]);
const batchSchema = z.object({
  name: z.string().trim().min(1).max(100),
  providerId: z.string().min(1),
  testSetId: z.string().min(1).optional(),
  asrDatasetId: z.string().uuid().optional(),
  deviceId: z.string().min(1).optional(),
  maxCases: z.number().int().min(1).max(20),
  maxCostCny: z.number().min(0.01).max(10),
  mode: z.enum(['PIPELINE', 'LLM', 'ASR', 'TTS']).default('PIPELINE'),
});
const idSchema = z.object({ id: z.string().uuid() });
const exportSchema = z.object({ id: z.string().uuid(), format: z.enum(['csv', 'json', 'html']) });
const artifactSchema = z.object({ path: z.string().min(1) });
const audioItemSchema = z.object({
  fileName: z.string().trim().min(1).max(200),
  expectedText: z.string().trim().min(1).max(500),
  mimeType: z.enum(['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/webm', 'audio/ogg']),
  audioBase64: z.string().min(1).max(2_800_000),
});

export async function registerOperationsAiValidationRoutes(server: FastifyInstance): Promise<void> {
  server.post('/api/operations/ai-validation/companion-preview', async (request, reply) => {
    const actor = requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const body = companionPreviewSchema.parse(request.body);
    await getDevice(body.deviceId);
    reply.header('Cache-Control', 'no-store');
    if (body.step === 'ENTER') {
      const replyText = '嗨，你来啦。今天过得怎么样？想放松一会儿的话，我陪你聊聊。';
      return runVoiceWork(body.deviceId, () => voiceConversations.run({
        deviceId: body.deviceId, channel: 'pipeline-test', userId: actor.username,
      }, {}, async ({ id }) => {
        const audio = await synthesizeSpeech({ text: replyText });
        return { value: {
          conversationId: id, replyText, audioBase64: audio.audioBase64,
          audioMimeType: audio.audioMimeType, latencyMs: audio.latencyMs,
          error: audio.status === 'COMPLETED' && audio.audioBase64 ? null : '问候音频暂不可用',
        }, assistantReply: replyText };
      }), { priority: 0 });
    }
    const result = await runVoicePipeline({
      deviceId: body.deviceId, inputSource: 'TEXT_SIMULATION', text: body.text,
      conversationId: body.conversationId, applyToDevice: false, synthesizeSpeech: true,
      simulateOffline: 'MISS', requireWakeWord: false, replyStyle: 'LIVELY', llmTemperature: 0.55,
    }, { conversationChannel: 'pipeline-test', conversationUserId: actor.username, requireExistingConversation: true });
    return {
      conversationId: result.conversationId, replyText: result.replyText,
      audioBase64: result.ttsAudioBase64, audioMimeType: result.ttsAudioMimeType,
      latencyMs: result.totalLatencyMs,
      error: result.stages.some((stage) => stage.status === 'FAILED' || stage.status === 'NOT_CONFIGURED')
        ? '部分语音服务未完成，请检查 AI 服务配置' : null,
      ended: !voiceConversations.snapshot({ deviceId: body.deviceId, channel: 'pipeline-test', userId: actor.username }, body.conversationId),
    };
  });

  server.get('/api/operations/ai-validation/test-sets', async (request) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN', 'EDITOR', 'REVIEWER']);
    return listTestSetSummaries();
  });
  server.get('/api/operations/ai-validation/asr-datasets', async (request) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN', 'EDITOR', 'REVIEWER']);
    return listAsrDatasets();
  });
  server.post('/api/operations/ai-validation/asr-datasets', async (request) => {
    const actor = requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const datasets = await listAsrDatasets();
    if (datasets.length >= 10) throw new ApiError(429, 'ASR_DATASET_LIMIT', '音频测试集已达 10 个上限');
    const dataset = await createAsrDataset(z.object({
      name: z.string().trim().min(1).max(100),
      description: z.string().trim().max(500).default(''),
    }).parse(request.body));
    await appendLog({ type: 'AI', summary: '云端 ASR 测试集已创建', payload: {
      actor: actor.username, datasetId: dataset.id,
    } }).catch((error) => request.log.error(error, 'ASR dataset audit failed'));
    return dataset;
  });
  server.post('/api/operations/ai-validation/asr-datasets/:id/items', { bodyLimit: 4 * 1024 * 1024 }, async (request) => {
    const actor = requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const { id } = idSchema.parse(request.params);
    const body = audioItemSchema.parse(request.body);
    const dataset = (await listAsrDatasets()).find((item) => item.id === id);
    if (!dataset) throw new ApiError(404, 'ASR_DATASET_NOT_FOUND', '音频测试集不存在');
    if (dataset.items.length >= 50) throw new ApiError(429, 'ASR_DATASET_FULL', '单个音频测试集最多 50 条');
    const audio = Buffer.from(body.audioBase64, 'base64');
    if (!audio.length || audio.length > 2 * 1024 * 1024) {
      throw new ApiError(422, 'INVALID_AUDIO_SIZE', '单个音频不能超过 2 MB');
    }
    const updated = await addAsrDatasetItem(id, body);
    await appendLog({ type: 'AI', summary: '云端 ASR 测试音频已上传', payload: {
      actor: actor.username, datasetId: id, itemId: updated.items.at(-1)?.id,
    } }).catch((error) => request.log.error(error, 'ASR audio audit failed'));
    return updated;
  });
  server.delete('/api/operations/ai-validation/asr-datasets/:id', async (request) => {
    const actor = requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const { id } = idSchema.parse(request.params);
    if ((await listBatchTestRuns()).some((run) => run.asrDatasetId === id && ['QUEUED', 'RUNNING'].includes(run.status))) {
      throw new ApiError(409, 'ASR_DATASET_IN_USE', '测试任务运行中，不能删除音频测试集');
    }
    await deleteAsrDataset(id);
    await appendLog({ type: 'AI', summary: '云端 ASR 测试集已删除', payload: {
      actor: actor.username, datasetId: id,
    } }).catch((error) => request.log.error(error, 'ASR dataset deletion audit failed'));
    return { success: true };
  });

  // Both modes are text-only: no device command, audio generation or playback.
  server.post('/api/operations/ai-validation/preview', async (request) => {
    const actor = requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const body = previewSchema.parse(request.body);
    const deviceId = body.deviceId ?? 'DX-OPS-TEST';
    try {
      const result = body.mode === 'PIPELINE'
        ? await runVoicePipeline({
            deviceId, inputSource: 'TEXT_SIMULATION', text: body.text,
            providerId: body.providerId, applyToDevice: false,
            synthesizeSpeech: false, simulateOffline: 'MISS', requireWakeWord: false,
          })
        : await runLlmModuleTest({ text: body.text, providerId: body.providerId, deviceId });
      const costCny = 'cost' in result ? result.cost.totalCny : result.usage.costCny ?? 0;
      const latencyMs = 'totalLatencyMs' in result ? result.totalLatencyMs : result.latencyMs;
      const inputTokens = 'cost' in result ? result.cost.inputTokens : result.usage.inputTokens;
      const outputTokens = 'cost' in result ? result.cost.outputTokens : result.usage.outputTokens;
      const failed = 'stages' in result
        ? result.stages.some((stage) => stage.status === 'FAILED') : Boolean(result.error);
      const auditRecorded = await appendLog({ type: 'AI', summary: '运营单条 AI 验证', payload: {
        actor: actor.username, mode: body.mode, inputText: body.text, providerId: body.providerId, deviceId,
        resultType: result.aiResult.resultType, intent: result.aiResult.intent,
        safetyDecision: result.safetyResult.decision, latencyMs,
        inputTokens, outputTokens, costCny,
        route: 'route' in result ? result.route : 'LLM_ONLY',
        status: failed ? 'FAILED' : 'COMPLETED',
        deviceCommandDispatched: false,
      } }).then(() => true).catch((error) => { request.log.error(error, 'AI preview audit failed'); return false; });
      return { ...result, mode: body.mode, deviceCommandDispatched: false, auditRecorded };
    } catch (error) {
      await appendLog({ type: 'AI', summary: '运营单条 AI 验证失败', payload: {
        actor: actor.username, mode: body.mode, inputText: body.text, providerId: body.providerId, deviceId,
        status: 'FAILED', deviceCommandDispatched: false,
      } }).catch((auditError) => request.log.error(auditError, 'AI preview failure audit failed'));
      throw error;
    }
  });

  server.get('/api/operations/ai-validation/runs', async (request) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN', 'EDITOR', 'REVIEWER']);
    return listBatchTestRuns();
  });
  server.get('/api/operations/ai-validation/runs/:id', async (request) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN', 'EDITOR', 'REVIEWER']);
    const run = await getBatchTestRun(idSchema.parse(request.params).id);
    return run;
  });
  server.post('/api/operations/ai-validation/runs', async (request) => {
    const actor = requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const body = batchSchema.parse(request.body);
    if (body.mode === 'ASR' ? !body.asrDatasetId || body.testSetId : !body.testSetId || body.asrDatasetId) {
      throw new ApiError(422, 'BATCH_SOURCE_INVALID', 'ASR 请选择音频测试集，其他模式请选择文本测试集');
    }
    const { mode, ...options } = body;
    const run = await startBatchTest({ ...options, kind: mode, repeatCount: 1, caseIds: [] });
    const auditRecorded = await appendLog({ type: 'AI', summary: '运营批量 AI 验证已启动', payload: {
      actor: actor.username, mode, runId: run.id, providerId: body.providerId,
      testSetId: body.testSetId, asrDatasetId: body.asrDatasetId,
      maxCases: body.maxCases, maxCostCny: body.maxCostCny, deviceCommandDispatched: false,
    } }).then(() => true).catch((error) => { request.log.error(error, 'AI batch audit failed'); return false; });
    return { ...run, auditRecorded };
  });
  server.post('/api/operations/ai-validation/runs/:id/cancel', async (request) => {
    const actor = requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const run = await getBatchTestRun(idSchema.parse(request.params).id);
    const cancelled = await cancelBatchTest(run.id);
    await appendLog({ type: 'AI', summary: '运营批量 AI 验证已停止', payload: {
      actor: actor.username, runId: run.id,
    } }).catch((error) => request.log.error(error, 'AI batch cancellation audit failed'));
    return cancelled;
  });
  server.delete('/api/operations/ai-validation/runs/:id', async (request) => {
    const actor = requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const { id } = idSchema.parse(request.params);
    await deleteBatchTestRun(id);
    await appendLog({ type: 'AI', summary: '云端批量测试记录已删除', payload: {
      actor: actor.username, runId: id,
    } }).catch((error) => request.log.error(error, 'AI batch deletion audit failed'));
    return { success: true };
  });
  server.post('/api/operations/ai-validation/runs/:id/retry', async (request) => {
    const actor = requireOperationsRole(request.headers.authorization, ['ADMIN']);
    const run = await getBatchTestRun(idSchema.parse(request.params).id);
    if (!run.maxCostCny || run.maxCostCny > 10 || run.maxCases > 20) {
      throw new ApiError(422, 'BATCH_RETRY_LIMIT', '旧任务不符合云端费用和条数限制，请新建任务');
    }
    const retried = await retryFailedBatchTest(run.id);
    await appendLog({ type: 'AI', summary: '云端批量测试失败项已重试', payload: {
      actor: actor.username, previousRunId: run.id, runId: retried.id,
    } }).catch((error) => request.log.error(error, 'AI batch retry audit failed'));
    return retried;
  });
  server.get('/api/operations/ai-validation/runs/:id/export', async (request, reply) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN', 'EDITOR', 'REVIEWER']);
    const run = await getBatchTestRun(idSchema.parse(request.params).id);
    const exported = await exportBatchTestRun(run.id, 'csv');
    return reply
      .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(exported.fileName)}`)
      .type(exported.contentType)
      .send(exported.body);
  });
  server.get('/api/operations/ai-validation/runs/:id/export/:format', async (request, reply) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN', 'EDITOR', 'REVIEWER']);
    const { id, format } = exportSchema.parse(request.params);
    const exported = await exportBatchTestRun(id, format);
    return reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(exported.fileName)}`)
      .type(exported.contentType).send(exported.body);
  });
  server.get('/api/operations/ai-validation/artifacts/:path', async (request, reply) => {
    requireOperationsRole(request.headers.authorization, ['ADMIN', 'EDITOR', 'REVIEWER']);
    const artifact = await getTestArtifact(artifactSchema.parse(request.params).path);
    return reply.header('Cache-Control', 'no-store').type(artifact.mimeType).send(artifact.data);
  });
}
