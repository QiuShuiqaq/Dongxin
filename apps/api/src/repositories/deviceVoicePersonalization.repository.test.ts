import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

let store: Record<string, unknown> = {};
mock.module(new URL('../storage.js', import.meta.url).href, { namedExports: {
  readJsonFile: async () => structuredClone(store),
  updateJsonFile: async (_name: string, _fallback: unknown, update: (current: unknown) => { value: Record<string, unknown>; result: unknown }) => {
    const next = update(structuredClone(store));
    store = next.value;
    return next.result;
  },
} });
const {
  activeVoiceInterestTopics,
  clearDeviceVoiceMemory,
  getDeviceVoicePersonalization,
  patchDeviceVoicePersonalization,
  rememberDeviceVoiceInterest,
} = await import('./deviceVoicePersonalization.repository.js');

test('device voice preference is bounded, partial and independent per device', async () => {
  store = {};
  assert.deepEqual(await getDeviceVoicePersonalization('DX-1'), {
    deviceId: 'DX-1', ttsVoice: null, replyStyle: 'LIVELY', memoryEnabled: true, topics: [],
  });
  await patchDeviceVoicePersonalization('DX-1', { ttsVoice: 'longxiaochun_v3' });
  await patchDeviceVoicePersonalization('DX-1', { replyStyle: 'WARM' });
  const saved = await getDeviceVoicePersonalization('DX-1');
  assert.equal(saved.ttsVoice, 'longxiaochun_v3');
  assert.equal(saved.replyStyle, 'WARM');
  assert.equal((await getDeviceVoicePersonalization('DX-2')).ttsVoice, null);
  await assert.rejects(patchDeviceVoicePersonalization('DX-1', { replyStyle: 'UNSAFE' }));
  await assert.rejects(patchDeviceVoicePersonalization('DX-1', { ttsVoice: '../invalid' }));
});

test('memory stores only bounded non-sensitive topics, can be disabled and cleared', async () => {
  store = {};
  await rememberDeviceVoiceInterest('DX-1', '我想聊聊宇宙和太空');
  let preference = await getDeviceVoicePersonalization('DX-1');
  assert.deepEqual(activeVoiceInterestTopics(preference), ['天文与太空']);
  assert.equal(JSON.stringify(store).includes('我想聊聊'), false);
  await rememberDeviceVoiceInterest('DX-1', '我不想聊太空了');
  preference = await getDeviceVoicePersonalization('DX-1');
  assert.equal(preference.topics.length, 1);
  await patchDeviceVoicePersonalization('DX-1', { memoryEnabled: false });
  await rememberDeviceVoiceInterest('DX-1', '我们聊聊音乐');
  preference = await getDeviceVoicePersonalization('DX-1');
  assert.deepEqual(activeVoiceInterestTopics(preference), []);
  assert.equal(preference.topics.length, 1);
  const cleared = await clearDeviceVoiceMemory('DX-1');
  assert.deepEqual(cleared.topics, []);
});
