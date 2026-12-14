import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';

// Every API request is intercepted; no device, provider, or COM port is reachable.
const port = 4022;
const device = {
  id: 'DX-RD-UI-001', name: '联调样机', status: 'ONLINE', protocol: 'MQTT',
  model: 'DX-AI-BATH-C3-LICHUANG-AUDIO', firmwareVersion: '1.1.0',
  capabilities: { voiceTestControl: true, audioPlayback: true }, updatedAt: '2026-11-15T01:00:00Z',
};
const provider = { id: 'fixture-llm', name: '测试模型', model: 'fixture-model', serviceType: 'LLM', enabled: true };
const ttsProvider = { id: 'fixture-tts', name: '测试语音', model: 'cosyvoice-v3-flash', serviceType: 'TTS', enabled: true };
const consoleData = {
  environment: 'LOCAL_PREPRODUCTION', devices: [device], providers: [provider],
  recentCommands: [], recentEvents: [], alerts: [], auditLogs: [], products: [], knowledgeDocuments: [],
  knowledgeStats: { published: 0, review: 0, drafts: 0, archived: 0 }, logCount: 0,
  proactiveSettings: {}, mqtt: { enabled: true, connected: true, brokerUrl: 'mqtts://test.invalid' },
  metrics: { totalDevices: 1, onlineDevices: 1, faultDevices: 0, openAlerts: 0, completedCommands: 0, commandSuccessRate: 100 },
  productionReadiness: { database: 'TEST', pilotDeviceCount: 1, pilotDeviceLimit: 1, mqtt: 'TEST', authentication: 'TEST', deployment: 'TEST' },
};
const history = { items: [{
  id: 'history-1', sessionId: 'history-session-1', deviceId: device.id,
  inputSource: 'DEVICE_AUDIO', inputText: '小东小东，今天适合洗澡吗？',
  replyText: '室温合适，洗澡前可以先打开换气。', route: 'LLM', result: 'COMPLETED',
  intent: null, safetyDecision: null, commandStatus: null, error: null,
  latencyMs: 1450, stageLatencies: { ASR: 420, LLM: 650, TTS: 380 }, queueLatencyMs: 80,
  costCny: 0.0012, createdAt: '2026-11-15T01:00:00Z',
}], total: 1, page: 1, pageSize: 20 };
const timeline = { deviceId: device.id, diagnostics: [{
  id: 'playback-1', deviceId: device.id, stage: 'PLAYBACK_COMPLETED',
  turnId: 'turn-result-1', createdAt: '2026-11-15T01:01:00Z', uptimeMs: 1000,
}], serverTurns: [{
  id: 'history-1', sessionId: 'history-session-1', turnId: 'turn-result-1', result: 'COMPLETED', route: 'LLM',
  inputText: '小东小东，今天适合洗澡吗？', replyText: '室温合适，洗澡前可以先打开换气。',
  createdAt: '2026-11-15T01:00:00Z', error: null, stages: { ASR: true, LLM: true, TTS: true },
  latencyMs: 1450, stageLatencies: { ASR: 420, LLM: 650, TTS: 380 }, queueLatencyMs: 80,
  playback: 'COMPLETED', playbackError: null,
}] };
const server = spawn(process.execPath, ['../../node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
  cwd: 'apps/operations-console', stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
let browser;
server.stdout.on('data', (chunk) => { output += chunk; });
server.stderr.on('data', (chunk) => { output += chunk; });
try {
  for (let i = 0; i < 100 && !output.includes('Local:'); i++) {
    if (server.exitCode !== null) throw new Error(`Vite exited: ${output}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!output.includes('Local:')) throw new Error(`Vite did not start: ${output}`);
  const edgePath = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  browser = await chromium.launch({ headless: true, ...(existsSync(edgePath) ? { executablePath: edgePath } : {}) });
  await mkdir('.artifacts', { recursive: true });
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport, locale: 'zh-CN' });
    const failures = [];
    const starts = [];
    const playbackStarts = [];
    const companionTurns = [];
    let session = null;
    let playbackRecord = null;
    let playbackPolls = 0;
    let preferences = { deviceId: device.id, volumePercent: 80, ttsVoice: null, replyStyle: 'NATURAL', memoryEnabled: true };
    page.on('pageerror', (error) => failures.push(error.message));
    await page.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname;
      if (path === '/api/auth/session') return route.fulfill({ json: { mode: 'ENABLED', user: { username: 'fixture', displayName: '管理员', role: 'ADMIN' } } });
      if (path === '/api/operations/console') return route.fulfill({ json: consoleData });
      if (path === '/api/operations/ai-services') return route.fulfill({ json: { defaults: { ASR: '', LLM: '', TTS: ttsProvider.id }, providers: [ttsProvider] } });
      if (path === '/api/operations/ai-services/tts-voices') return route.fulfill({ json: { providerId: ttsProvider.id, model: ttsProvider.model, voices: [{ value: 'longxiaoxia_v3', label: '龙小夏' }] } });
      if (path === '/api/operations/ai-services/tts-preview') return route.fulfill({ json: { audioBase64: 'UklGRg==', audioMimeType: 'audio/wav', latencyMs: 240, costCny: 0.0001 } });
      if (path === `/api/operations/devices/${device.id}/voice-preferences`) {
        if (request.method() === 'PUT') preferences = { ...preferences, ...request.postDataJSON() };
        return route.fulfill({ json: preferences });
      }
      if (path === `/api/operations/devices/${device.id}/voice-memory`) return route.fulfill({ json: { deviceId: device.id, memoryEnabled: preferences.memoryEnabled, topics: [] } });
      if (path === `/api/operations/devices/${device.id}/tts-playback-test` && request.method() === 'POST') {
        const body = request.postDataJSON();
        playbackStarts.push(body);
        playbackPolls = 0;
        playbackRecord = {
          id: '22222222-2222-4222-8222-222222222222', deviceId: device.id, text: body.text,
          target: 'DEVICE', status: 'COMMAND_SENT', message: '播放命令已发送，等待开发板响应',
          providerId: ttsProvider.id, providerName: ttsProvider.name, latencyMs: 240, costCny: 0.0001,
          durationMs: 1500, byteLength: 48000, volumePercent: body.volumePercent,
          listenAfterPlayback: false, createdAt: '2026-11-15T01:02:00Z', updatedAt: '2026-11-15T01:02:00Z',
        };
        return route.fulfill({ json: playbackRecord });
      }
      if (path === `/api/operations/devices/${device.id}/tts-playback-test/${playbackRecord?.id}/stop` && request.method() === 'POST') {
        playbackRecord = { ...playbackRecord, status: 'CANCELLED', message: '播放已停止' };
        return route.fulfill({ json: playbackRecord });
      }
      if (path === `/api/operations/devices/${device.id}/tts-playback-test/${playbackRecord?.id}` && request.method() === 'GET') {
        playbackPolls += 1;
        return route.fulfill({ json: { ...playbackRecord, status: playbackPolls >= 2 ? 'COMPLETED' : 'PLAYING' } });
      }
      if (path === `/api/operations/devices/${device.id}/voice-timeline`) return route.fulfill({ json: timeline });
      if (path === '/api/operations/voice-history') return route.fulfill({ json: history });
      if (path === '/api/operations/voice-tests' && request.method() === 'GET') return route.fulfill({ json: session ? [session] : [] });
      if (path.startsWith('/api/operations/voice-tests/') && request.method() === 'GET') return route.fulfill({ json: session });
      if (path === '/api/operations/voice-tests' && request.method() === 'POST') {
        const body = request.postDataJSON();
        starts.push(body);
        session = {
          id: '11111111-1111-4111-8111-111111111111', deviceId: device.id,
          mode: body.mode, allowDeviceControl: body.allowDeviceControl, status: 'COMMAND_SENT',
          message: '等待设备', requestedAt: '2026-11-15T01:00:00Z', updatedAt: '2026-11-15T01:00:00Z',
          turns: [], result: null, settings: body.settings, continuous: true,
        };
        return route.fulfill({ json: session });
      }
      if (path === '/api/operations/ai-validation/test-sets') return route.fulfill({ json: [{ id: 'test-set-1', name: '基础对话', caseCount: 2 }] });
      if (path === '/api/operations/ai-validation/companion-preview') {
        const body = request.postDataJSON();
        companionTurns.push(body);
        const ended = body.text === '我想安静一会儿';
        return route.fulfill({ json: {
          conversationId: '33333333-3333-4333-8333-333333333333',
          replyText: body.step === 'ENTER' ? '嗨，你来啦。今天过得怎么样？' :
            ended ? '好，想聊的时候再叫我。' : '听起来今天挺累的，先缓一缓吧。',
          audioBase64: 'UklGRg==', audioMimeType: 'audio/wav', latencyMs: 615, error: null, ended,
        } });
      }
      if (path === '/api/operations/ai-validation/asr-datasets') return route.fulfill({ json: [] });
      if (path === '/api/operations/ai-validation/runs') return route.fulfill({ json: [] });
      if (path.startsWith('/api/')) {
        failures.push(`Unexpected API: ${request.method()} ${path}`);
        return route.abort();
      }
      return route.continue();
    });

    await page.goto(`http://127.0.0.1:${port}/#voice-validation`);
    await page.getByText('线上对话', { exact: true }).waitFor();
    await page.getByText('室温合适，洗澡前可以先打开换气。').waitFor();
    await page.locator('.ops-voice-stage-metrics', { hasText: 'ASR 420 ms' }).waitFor();
    await page.getByText('设备回报播放完成', { exact: true }).waitFor();
    await page.screenshot({ path: `.artifacts/ops-voice-observe-${viewport.width}.png`, fullPage: true });
    await page.getByText('陪伴体验', { exact: true }).first().click();
    await page.getByRole('button', { name: '模拟进门' }).click();
    await page.getByText('嗨，你来啦。今天过得怎么样？').waitFor();
    await page.getByRole('button', { name: '今天有点累' }).click();
    await page.getByText('听起来今天挺累的，先缓一缓吧。').waitFor();
    await page.getByRole('button', { name: '我想安静一会儿' }).click();
    await page.getByText('已安静', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: '发送陪伴消息' }).isDisabled(), true);
    assert.deepEqual(companionTurns.map((turn) => turn.step), ['ENTER', 'REPLY', 'REPLY']);
    assert.equal(companionTurns[1].conversationId, companionTurns[2].conversationId);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'companion preview overflows');
    await page.screenshot({ path: `.artifacts/ops-voice-companion-${viewport.width}.png`, fullPage: true });
    await page.getByText('实板连续测试', { exact: true }).first().click();
    await page.getByRole('button', { name: '开始测试' }).waitFor();
    assert.equal(await page.getByRole('button', { name: '开始测试' }).isEnabled(), true);
    await page.locator('.ops-voice-sound-settings .ant-slider').waitFor();
    await page.getByLabel('设备在线回复音色').waitFor();
    await page.getByLabel('设备在线回复音色').click();
    await page.getByText('龙小夏', { exact: true }).last().click();
    assert.equal(preferences.ttsVoice, 'longxiaoxia_v3');
    await page.getByRole('button', { name: '浏览器试听' }).click();
    await page.getByText('TTS 240 ms', { exact: false }).waitFor();
    await page.getByRole('button', { name: '设备试听' }).click();
    assert.equal(playbackStarts.length, 1);
    assert.equal(playbackStarts[0].voice, 'longxiaoxia_v3');
    assert.equal(playbackStarts[0].volumePercent, 80);
    await page.getByText('设备回报播放完成，请现场确认声音').waitFor({ timeout: 8000 });
    await page.screenshot({ path: `.artifacts/ops-voice-test-${viewport.width}.png`, fullPage: true });
    await page.getByRole('button', { name: '设备试听' }).click();
    await page.getByRole('button', { name: '停止试听' }).click();
    await page.getByText('设备试听已停止').waitFor();
    await page.getByRole('button', { name: '开始测试' }).click();
    await page.getByText('等待设备', { exact: true }).first().waitFor();
    assert.equal(await page.getByRole('button', { name: '设备试听' }).isDisabled(), true);
    assert.equal(starts.length, 1);
    assert.equal(starts[0].allowDeviceControl, false);
    assert.equal(starts[0].deviceId, device.id);
    assert.equal(starts[0].settings.endpointSilenceMs, 1200);
    assert.equal(starts[0].settings.ttsVoice, 'longxiaoxia_v3');
    session = { ...session, status: 'COMPLETED', message: '设备端测试完成', turns: [{
      id: '11111111-1111-4111-8111-111111111112', at: '2026-11-15T01:01:00Z', durationMs: 2200,
      result: {
        sessionId: 'turn-result-1', transcript: '今天心情怎么样？', replyText: '今天心情不错。',
        route: 'LLM', totalLatencyMs: 1450, cost: { totalCny: 0.0012 },
        stages: [
          { key: 'ASR', label: '语音识别', status: 'COMPLETED', latencyMs: 420 },
          { key: 'LLM', label: '对话', status: 'COMPLETED', latencyMs: 650 },
          { key: 'TTS', label: '语音合成', status: 'COMPLETED', latencyMs: 380 },
        ],
      },
    }] };
    await page.getByRole('button', { name: '刷新语音数据' }).click();
    await page.getByText('ASR 原文').waitFor();
    await page.getByText('录音 2200 ms').waitFor();
    await page.getByText('设备回报播放完成', { exact: true }).waitFor();

    await page.locator('.ops-nav-group button[title="批量测试"]').click();
    await page.getByText('任务记录', { exact: true }).waitFor();
    await page.getByRole('button', { name: '启动批量测试' }).waitFor();
    await page.screenshot({ path: `.artifacts/ops-batch-${viewport.width}.png`, fullPage: true });
    assert.equal(failures.length, 0, failures.join('\n'));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'horizontal overflow');
    await page.close();
  }
  console.log('Operations voice and batch UI passed on desktop and mobile with all API requests intercepted.');
} finally {
  await browser?.close();
  if (server.exitCode === null) server.kill();
}
