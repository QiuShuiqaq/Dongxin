import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { ApiError } from '../http/apiError.js';

let reservations = 0;
let allowed = true;
mock.module(new URL('../repositories/consumer.repository.js', import.meta.url).href, {
  namedExports: { reserveConsumerAiRequest: async (_userId: string, deviceId: string, userLimit: number, deviceLimit: number) => {
    assert.equal(deviceId, 'DX-001');
    assert.equal(userLimit, 100);
    assert.equal(deviceLimit, 300);
    reservations++;
    if (!allowed) throw new ApiError(429, 'CONSUMER_AI_DAILY_LIMIT', '今天的文字问答次数已用完');
  } },
});
const { withConsumerAiQuota } = await import('./consumerAiQuota.service.js');

test('one user cannot start simultaneous paid requests', async () => {
  reservations = 0;
  allowed = true;
  let release!: () => void;
  const first = withConsumerAiQuota('user-a', 'DX-001', () => new Promise<void>((resolve) => { release = resolve; }));
  await assert.rejects(withConsumerAiQuota('user-a', 'DX-001', async () => undefined),
    (error: { code?: string }) => error.code === 'CONSUMER_AI_BUSY');
  assert.equal(reservations, 1);
  await withConsumerAiQuota('user-b', 'DX-001', async () => undefined);
  assert.equal(reservations, 2);
  release();
  await first;
  await withConsumerAiQuota('user-a', 'DX-001', async () => undefined);
  assert.equal(reservations, 3);
});

test('denied requests do not invoke a model and uncertain failures still count', async () => {
  reservations = 0;
  allowed = false;
  let called = false;
  await assert.rejects(withConsumerAiQuota('user-c', 'DX-001', async () => { called = true; }),
    (error: { code?: string }) => error.code === 'CONSUMER_AI_DAILY_LIMIT');
  assert.equal(called, false);
  allowed = true;
  await assert.rejects(withConsumerAiQuota('user-c', 'DX-001', async () => { throw new Error('provider timeout'); }), /provider timeout/);
  assert.equal(reservations, 2);
  await withConsumerAiQuota('user-c', 'DX-001', async () => undefined);
  assert.equal(reservations, 3);
});
