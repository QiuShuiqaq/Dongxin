import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const dataDir = await mkdtemp(join(tmpdir(), 'dongxin-catalog-thinking-'));
const originalDataDir = process.env.DONGXIN_DATA_DIR;
const originalAliKey = process.env.DASHSCOPE_API_KEY;
const originalDeepSeekKey = process.env.DEEPSEEK_API_KEY;
process.env.DONGXIN_DATA_DIR = dataDir;
process.env.DASHSCOPE_API_KEY = 'fixture-only';
process.env.DEEPSEEK_API_KEY = 'fixture-only';

const { addCatalogModel } = await import('./providerCatalog.service.js');

after(async () => {
  if (originalDataDir === undefined) delete process.env.DONGXIN_DATA_DIR;
  else process.env.DONGXIN_DATA_DIR = originalDataDir;
  if (originalAliKey === undefined) delete process.env.DASHSCOPE_API_KEY;
  else process.env.DASHSCOPE_API_KEY = originalAliKey;
  if (originalDeepSeekKey === undefined) delete process.env.DEEPSEEK_API_KEY;
  else process.env.DEEPSEEK_API_KEY = originalDeepSeekKey;
  await rm(dataDir, { recursive: true, force: true });
});

test('new Qwen3.6 Flash catalog providers use non-thinking JSON-compatible mode', async () => {
  for (const modelId of ['qwen3.6-flash', 'qwen3.6-flash-2026-04-16']) {
    const provider = await addCatalogModel('aliyun', { modelId });
    assert.deepEqual(provider.requestBody, { enable_thinking: false });
  }

  const newerQwen = await addCatalogModel('aliyun', { modelId: 'qwen3.7-flash' });
  const deepSeek = await addCatalogModel('deepseek', { modelId: 'deepseek-flash' });
  assert.equal(newerQwen.requestBody, undefined);
  assert.equal(deepSeek.requestBody, undefined);
});
