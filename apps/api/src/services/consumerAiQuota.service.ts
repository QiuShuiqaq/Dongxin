import { ApiError } from '../http/apiError.js';
import { reserveConsumerAiRequest } from '../repositories/consumer.repository.js';

const activeUsers = new Set<string>();

function limit(name: string, fallback: number): number {
  const value = process.env[name] ?? String(fallback);
  if (!/^[0-9]+$/.test(value) || Number(value) < 1 || Number(value) > 1000) {
    throw new ApiError(503, 'CONSUMER_AI_CONFIG_INVALID', '家庭 AI 服务暂不可用');
  }
  return Number(value);
}

export async function withConsumerAiQuota<T>(userId: string, deviceId: string, work: () => Promise<T>): Promise<T> {
  if (activeUsers.has(userId)) throw new ApiError(429, 'CONSUMER_AI_BUSY', '上一条回答正在处理中，请稍候');
  activeUsers.add(userId);
  try {
    await reserveConsumerAiRequest(userId, deviceId,
      limit('CONSUMER_AI_DAILY_REQUEST_LIMIT', 100),
      limit('CONSUMER_AI_DEVICE_DAILY_REQUEST_LIMIT', 300));
    // Once admitted, a request is counted even if its result is uncertain or the provider fails.
    return await work();
  } finally {
    activeUsers.delete(userId);
  }
}
