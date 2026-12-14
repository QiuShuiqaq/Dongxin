import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Stm32LinkReportSchema } from './stm32Link.service.js';

const report = {
  deviceId: 'DX-PILOT-001',
  direction: 'RX',
  valid: true,
  result: 'OBSERVED',
  frame: 'AA 55',
};

test('STM32 link accepts CI wake and local control traces', () => {
  for (const eventType of ['CI_WAKE', 'CI_LOCAL_APPLIED']) {
    assert.equal(Stm32LinkReportSchema.safeParse({ ...report, eventType }).success, true);
  }
  assert.equal(Stm32LinkReportSchema.safeParse({ ...report, eventType: 'UNKNOWN' }).success, false);
});
