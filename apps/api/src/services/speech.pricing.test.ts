import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
import { ModelProviderSchema } from '@dongxin/shared';

const asrBase = ModelProviderSchema.parse({
  id: 'asr-pricing-fixture', name: 'ASR fixture', type: 'OPENAI_COMPATIBLE',
  serviceType: 'ASR', protocol: 'HTTP_JSON', enabled: true, model: 'asr-fixture',
  baseUrl: 'https://fixture.invalid/asr',
});
const ttsBase = ModelProviderSchema.parse({
  id: 'tts-pricing-fixture', name: 'TTS fixture', type: 'OPENAI_COMPATIBLE',
  serviceType: 'TTS', protocol: 'HTTP_JSON', enabled: true, model: 'tts-fixture',
  baseUrl: 'https://fixture.invalid/tts',
});
let asrProvider = asrBase;
let ttsProvider = ttsBase;
const requests: Array<{ url: string; body: Record<string, unknown> }> = [];

const replace = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports });

replace('./provider.service.js', {
  listProviders: async () => [asrProvider, ttsProvider],
  getDefaultProviderForService: async (serviceType: 'ASR' | 'TTS') => serviceType === 'ASR' ? asrProvider : ttsProvider,
  findProviderForService: () => { throw new Error('Unexpected provider lookup'); },
});
replace('../envStore.js', { isEnvConfigured: () => true });
replace('../repositories/productionCost.repository.js', {
  getProductionCostSettings: async () => { throw new Error('Unexpected legacy pricing lookup'); },
});
replace('../runtime/workload.js', {
  runAiWork: async (_stage: string, operation: () => Promise<unknown>) => operation(),
  currentWorkSignal: () => null,
});
mock.method(globalThis, 'fetch', async (input: unknown, init?: RequestInit) => {
  requests.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
  return Response.json(String(input).includes('/asr')
    ? { text: 'fixture transcript' }
    : { audioBase64: 'Zml4dHVyZQ==' });
});

const { transcribeAudio, synthesizeSpeech } = await import('./speech.service.js');

beforeEach(() => {
  asrProvider = asrBase;
  ttsProvider = ttsBase;
  requests.length = 0;
});

test('successful speech requests without a configured provider rate are flagged as unpriced', async () => {
  const asr = await transcribeAudio({ audioBase64: 'Zml4dHVyZQ==', mimeType: 'audio/wav' });
  const tts = await synthesizeSpeech({ text: 'fixture unpriced response' });
  assert.equal(asr.status, 'COMPLETED');
  assert.equal(asr.costCny, 0);
  assert.equal(asr.pricingUnavailable, true);
  assert.equal(tts.status, 'COMPLETED');
  assert.equal(tts.costCny, 0);
  assert.equal(tts.pricingUnavailable, true);

  const cached = await synthesizeSpeech({ text: 'fixture unpriced response' });
  assert.equal(cached.cacheHit, true);
  assert.equal(cached.pricingUnavailable, false);
});

test('explicit zero-price speech models are not flagged as missing pricing', async () => {
  asrProvider = ModelProviderSchema.parse({ ...asrBase, billingMode: 'PER_REQUEST', pricePerRequestCny: 0 });
  ttsProvider = ModelProviderSchema.parse({ ...ttsBase, pricePer10KCharsCny: 0 });
  const asr = await transcribeAudio({ audioBase64: 'Zml4dHVyZQ==', mimeType: 'audio/wav' });
  const tts = await synthesizeSpeech({ text: 'fixture zero-price response' });
  assert.equal(asr.status, 'COMPLETED');
  assert.equal(asr.pricingUnavailable, false);
  assert.equal(tts.status, 'COMPLETED');
  assert.equal(tts.pricingUnavailable, false);
});

test('time-billed ASR also requires a duration estimate', async () => {
  asrProvider = ModelProviderSchema.parse({ ...asrBase, billingMode: 'PER_HOUR', pricePerHourCny: 0.792 });
  const asr = await transcribeAudio({ audioBase64: 'Zml4dHVyZQ==', mimeType: 'audio/wav' });
  assert.equal(asr.status, 'COMPLETED');
  assert.equal(asr.pricingUnavailable, true);
});

test('a stored DashScope voice cannot break a different TTS provider', async () => {
  ttsProvider = ModelProviderSchema.parse({ ...ttsBase, voice: 'provider-default' });
  const tts = await synthesizeSpeech({ text: 'provider switch voice test', voice: 'longxiaochun_v3' });
  assert.equal(tts.status, 'COMPLETED');
  assert.equal(requests.at(-1)?.body.voice, 'provider-default');
});

test('DashScope only applies voices supported by its selected model', async () => {
  const previousKey = process.env.DASHSCOPE_API_KEY;
  process.env.DASHSCOPE_API_KEY = 'fixture-key';
  try {
    ttsProvider = ModelProviderSchema.parse({ ...ttsBase,
      model: 'cosyvoice-v3-flash', baseUrl: 'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
      apiKeyEnv: 'DASHSCOPE_API_KEY', voice: 'longxiaochun_v3',
    });
    const selected = await synthesizeSpeech({ text: 'supported voice test', voice: 'longxiaoxia_v3' });
    assert.equal(selected.status, 'COMPLETED');
    assert.equal((requests.at(-1)?.body.input as Record<string, unknown>).voice, 'longxiaoxia_v3');

    const fallback = await synthesizeSpeech({ text: 'unsupported voice test', voice: 'longanlingxi' });
    assert.equal(fallback.status, 'COMPLETED');
    assert.equal((requests.at(-1)?.body.input as Record<string, unknown>).voice, 'longxiaochun_v3');
  } finally {
    if (previousKey === undefined) delete process.env.DASHSCOPE_API_KEY;
    else process.env.DASHSCOPE_API_KEY = previousKey;
  }
});
