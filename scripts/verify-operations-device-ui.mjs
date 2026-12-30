import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';

// Every API request is intercepted, including command submissions.
const port = 4020;
const deviceId = 'DX-UI-TEST-001';
const device = { id: deviceId, name: '联调测试设备', status: 'ONLINE', protocol: 'MQTT', model: '测试型号', firmwareVersion: 'test', updatedAt: '2026-11-13T01:00:00Z' };
const simulatorId = 'DX-SIM-CLOUD-001';
const simulator = { ...device, id: simulatorId, name: '云端模拟设备', protocol: 'SIMULATOR' };
const state = { ambientTemperature: 31, humidity: 88, hasOccupancy: true };
const capabilities = {
  LIGHT_ON: true, LIGHT_OFF: true,
  VENTILATION_ON: true, VENTILATION_OFF: true,
  FAN_ON: true, FAN_OFF: true, SWING_ON: true, SWING_OFF: true,
  HEAT_WEAK_ON: false, HEAT_STRONG_ON: false, HEAT_WEAK_OFF: true,
  DRY_ON: false, DRY_OFF: true, SET_TIMER: false, STANDBY: true,
};
const readOnlyCapabilities = Object.fromEntries(Object.keys(capabilities).map((intent) => [intent, false]));
const consoleData = {
  environment: 'LOCAL_PREPRODUCTION', devices: [], recentCommands: [], recentEvents: [], alerts: [], auditLogs: [], products: [], knowledgeDocuments: [],
  knowledgeStats: { published: 0, review: 0, drafts: 0, archived: 0 }, logCount: 0, providers: [], proactiveSettings: {},
  mqtt: { enabled: true, connected: true, brokerUrl: 'mqtts://test.invalid' },
  metrics: { totalDevices: 1, onlineDevices: 1, faultDevices: 0, openAlerts: 0, completedCommands: 0, commandSuccessRate: 100 },
  productionReadiness: { database: 'TEST', pilotDeviceCount: 1, pilotDeviceLimit: 1, mqtt: 'TEST', authentication: 'TEST', deployment: 'TEST' },
};
const usage = { deviceId, from: '2026-11-01', to: '2026-11-13', turns: 2, unpricedTurns: 1, totalEstimatedCostCny: 0.03, unattributedEstimatedCostCny: 0.01, billing: 'ESTIMATE_NOT_PROVIDER_INVOICE', byStage: [
  { stage: 'ASR', requests: 1, estimatedCostCny: 0.005 }, { stage: 'LLM', requests: 1, estimatedCostCny: 0.01 }, { stage: 'TTS', requests: 1, estimatedCostCny: 0.005 },
] };
const conversationTurns = [
  { id: 'turn-1', sessionId: 'session-one', turnId: 'device-turn-one', deviceId, inputSource: 'DEVICE_AUDIO',
    inputText: '今天心情怎么样？', replyText: '今天心情不错，我们聊聊天。', route: 'LLM', result: 'COMPLETED',
    intent: null, safetyDecision: null, commandStatus: null, error: null, latencyMs: 2450, queueLatencyMs: 18,
    stageLatencies: { ASR: 510, LLM: 800, TTS: 1140 }, stageRequests: { ASR: true, LLM: true, TTS: true },
    costCny: 0.007123, costBreakdown: { asrCny: 0.0007, llmCny: 0.002123, ttsCny: 0.0043 },
    createdAt: '2026-11-13T01:02:00Z' },
  { id: 'turn-2', sessionId: 'session-two', turnId: 'device-turn-two', deviceId, inputSource: 'DEVICE_AUDIO',
    inputText: '再讲一个笑话。', replyText: '', route: 'LLM', result: 'FAILED', intent: null,
    safetyDecision: null, commandStatus: null, error: '模型请求失败', latencyMs: 980, queueLatencyMs: 0,
    stageLatencies: { ASR: 420, LLM: 560, TTS: null }, stageRequests: { ASR: true, LLM: true, TTS: false },
    costCny: 0.0007, costIncomplete: true, costBreakdown: { asrCny: 0.0007, llmCny: 0, ttsCny: 0 },
    createdAt: '2026-11-13T01:01:00Z' },
];
const server = spawn(process.execPath, ['../../node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { cwd: 'apps/operations-console', stdio: ['ignore', 'pipe', 'pipe'] });
let browser;
let serverOutput = '';
server.stdout.on('data', (data) => { serverOutput += data; });
server.stderr.on('data', (data) => { serverOutput += data; });
try {
  for (let i = 0; i < 100 && !serverOutput.includes('Local:'); i++) {
    if (server.exitCode !== null) throw new Error(`Vite exited: ${serverOutput}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!serverOutput.includes('Local:')) throw new Error(`Vite did not start: ${serverOutput}`);
  await mkdir('.artifacts', { recursive: true });
  browser = await chromium.launch({ headless: true, executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const context = await browser.newContext({ viewport, locale: 'zh-CN' });
    const page = await context.newPage();
    const submissions = [];
    const disconnects = [];
    const failures = [];
    let diagnosticsMode = 'ONLINE';
    let commandPublished = false;
    let commandStatus = null;
    let lastCommandIntent = 'LIGHT_OFF';
    let rejectPending = false;
    let rejectUnsafe = false;
    let historyError = false;
    let role = 'ADMIN';
    page.on('pageerror', (error) => failures.push(error.message));
    await page.route('**/api/**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname;
      let result;
      if (path === '/api/auth/session') result = { mode: 'ENABLED', user: { username: 'fixture', displayName: '测试管理员', role } };
      else if (path === '/api/operations/console') result = consoleData;
      else if (path === '/api/operations/devices') result = { items: url.searchParams.get('search') === simulatorId ? [simulator] : [device], total: 1, page: 1 };
      else if (path === `/api/operations/devices/${deviceId}`) result = { device, lastReport: null, recentEvents: [], recentCommands: [] };
      else if (path === `/api/operations/devices/${simulatorId}`) result = { device: simulator, lastReport: null, recentEvents: [], recentCommands: [] };
      else if (path === `/api/operations/devices/${deviceId}/diagnostics`) {
        if (diagnosticsMode === 'ERROR') {
          await route.fulfill({ status: 503, json: { message: '模拟诊断暂不可用' }, headers: { 'Access-Control-Allow-Origin': '*' } });
          return;
        }
        const recentEvents = ['REPORTED', 'VERIFIED'].includes(diagnosticsMode) ? [
          ...(diagnosticsMode === 'VERIFIED' ? [
            { id: 'verified-occupancy', type: 'OCCUPANCY', createdAt: '2026-11-13T01:00:05Z', payload: { hasOccupancy: true } },
            { id: 'verified-humidity', type: 'RADAR', createdAt: '2026-11-13T01:00:04Z', payload: { humidity: 66 } },
            { id: 'verified-temperature', type: 'STATE_REPORT', createdAt: '2026-11-13T01:00:03Z', payload: { verified: true, targetTemperature: 38 } },
            { id: 'verified-fault', type: 'FAULT', createdAt: '2026-11-13T01:00:02Z', payload: { faultCode: null } },
          ] : []),
          { id: 'stm32-status', type: 'PROTOCOL_TRACE', createdAt: '2026-11-13T01:00:01Z', payload: { direction: 'RX', valid: true, state: { light: true, ventilation: false, fan: true, swing: true, heater: 'weak', dry: false, remainingMinutes: 20, networkControlEnabled: true } } },
          { id: 'actual-state', type: 'STATE_REPORT', createdAt: '2026-11-13T01:00:00Z', payload: { ambientTemperature: 24, humidity: 0, hasOccupancy: false, targetTemperature: 40, faultCode: null } },
        ] : [];
        result = { device, state, connection: { status: ['REPORTED', 'VERIFIED', 'READONLY'].includes(diagnosticsMode) ? 'ONLINE' : diagnosticsMode, protocol: 'MQTT', canSendCommand: ['ONLINE', 'REPORTED', 'VERIFIED'].includes(diagnosticsMode), commandCapabilities: diagnosticsMode === 'READONLY' ? readOnlyCapabilities : capabilities }, recentEvents, recentCommands: commandStatus ? [{ id: 'fixture-command', intent: lastCommandIntent, status: commandStatus, createdAt: '2026-11-13T01:00:00Z' }] : [] };
      }
      else if (path === `/api/operations/devices/${deviceId}/usage`) result = usage;
      else if (path === `/api/operations/devices/${deviceId}/voice-history`) {
        if (historyError) {
          await route.fulfill({ status: 503, json: { error: { message: '记录服务暂不可用' } }, headers: { 'Access-Control-Allow-Origin': '*' } });
          return;
        }
        const secondPage = url.searchParams.get('page') === '2';
        result = { items: secondPage ? [conversationTurns[1]] : [conversationTurns[0]], page: secondPage ? 2 : 1, pageSize: 20, total: 21 };
      }
      else if (path === `/api/operations/devices/${deviceId}/voice-timeline`) result = {
        deviceId, diagnostics: [], serverTurns: [{ turnId: 'device-turn-one', playback: 'COMPLETED', playbackEvidence: 'DEVICE_REPORTED', playbackDurationMs: 1234 }],
      };
      else if (path === `/api/operations/devices/${deviceId}/commands` && request.method() === 'POST') {
        if (rejectPending) {
          await route.fulfill({ status: 409, json: { error: { code: 'DEVICE_COMMAND_PENDING', message: '该设备仍有未完成的远程联调命令，请等待设备回报后再操作' } } });
          return;
        }
        if (rejectUnsafe) {
          await route.fulfill({ status: 409, json: { error: { code: 'DEVICE_COMMAND_UNSAFE_STATE', message: '取暖运行中，不能关闭吹风' } } });
          return;
        }
        const submitted = request.postDataJSON();
        submissions.push(submitted);
        lastCommandIntent = submitted.intent;
        result = { command: { id: 'fixture-command', status: 'QUEUED' }, published: commandPublished, execution: commandPublished ? 'PENDING_DEVICE_RESULT' : 'DELIVERY_UNCONFIRMED' };
      } else if (path === `/api/operations/devices/${deviceId}/disconnect` && request.method() === 'POST') {
        disconnects.push(request.postDataJSON());
        result = { requestId: 'fixture-disconnect', requested: true, connectionClosed: 'UNCONFIRMED', mayReconnect: true };
      } else {
        failures.push(`Unexpected API request: ${request.method()} ${path}`);
        await route.abort();
        return;
      }
      await route.fulfill({ json: result, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' } });
    });
    await page.goto(`http://127.0.0.1:${port}/#devices`);
    await page.getByRole('button', { name: '联调测试设备' }).waitFor();
    assert.equal(await page.getByText('云端设备联调').count(), 0, 'detail must remain closed until a device is selected');
    await page.screenshot({ path: `.artifacts/operations-device-list-${viewport.width}.png`, fullPage: true });
    if (viewport.width < 700) await page.getByRole('button', { name: '联调测试设备' }).click();
    else await page.locator('.ops-device-list-shell').getByRole('button', { name: /查看/ }).click();
    await page.getByText('设备详情', { exact: true }).waitFor();
    await page.waitForTimeout(350);
    await page.screenshot({ path: `.artifacts/operations-device-profile-${viewport.width}.png`, fullPage: true });
    await page.locator('.ant-segmented-item', { hasText: '设备联调' }).click();
    await page.getByText('云端设备联调').waitFor();
    assert.ok(await page.getByText('近期未上报').count() >= 8);
    assert.equal(await page.getByText('31°C').count(), 0, 'simulator defaults must not be displayed as real reports');
    diagnosticsMode = 'REPORTED';
    await page.getByLabel('刷新设备诊断').click();
    await page.getByText('24°C').waitFor();
    assert.match(await page.locator('dt', { hasText: '照明状态' }).locator('..').locator('dd').innerText(), /^开启/);
    assert.match(await page.locator('dt', { hasText: '换气状态' }).locator('..').locator('dd').innerText(), /^关闭/);
    assert.match(await page.locator('dt', { hasText: '吹风状态' }).locator('..').locator('dd').innerText(), /^开启/);
    assert.match(await page.locator('dt', { hasText: '摆叶状态' }).locator('..').locator('dd').innerText(), /^开启/);
    assert.match(await page.locator('dt', { hasText: '取暖状态' }).locator('..').locator('dd').innerText(), /^弱暖/);
    assert.match(await page.locator('dt', { hasText: '除湿状态' }).locator('..').locator('dd').innerText(), /^关闭/);
    assert.match(await page.locator('dt', { hasText: '定时剩余' }).locator('..').locator('dd').innerText(), /^20 分钟/);
    assert.match(await page.locator('dt', { hasText: '网络控制' }).locator('..').locator('dd').innerText(), /^允许/);
    for (const [label, expected] of [
      ['设备故障', '故障回报未核验'], ['目标温度', '目标温度未核验'],
      ['环境湿度', '湿度传感器未核验'], ['人感信号', '人感传感器未核验'],
    ]) assert.equal(await page.locator('dt', { hasText: label }).locator('..').locator('dd').innerText(), expected);
    diagnosticsMode = 'VERIFIED';
    await page.getByLabel('刷新设备诊断').click();
    await page.getByText('66%').waitFor();
    assert.match(await page.locator('dt', { hasText: '设备故障' }).locator('..').locator('dd').innerText(), /^已上报无故障/);
    assert.match(await page.locator('dt', { hasText: '目标温度' }).locator('..').locator('dd').innerText(), /^38°C/);
    assert.match(await page.locator('dt', { hasText: '人感信号' }).locator('..').locator('dd').innerText(), /^检测到有人/);
    diagnosticsMode = 'ONLINE';
    await page.getByLabel('刷新设备诊断').click();
    await page.getByText('近期未上报').first().waitFor();
    await page.screenshot({ path: `.artifacts/operations-device-quick-actions-${viewport.width}.png`, fullPage: true });
    if (viewport.width < 700) {
      const drawerBody = page.locator('.ops-device-drawer .ant-drawer-body');
      const drawerWidthOverflow = await drawerBody.evaluate((element) => element.scrollWidth - element.clientWidth);
      assert.ok(drawerWidthOverflow <= 1, `drawer horizontal overflow: ${drawerWidthOverflow}px`);
      await drawerBody.evaluate((element) => { element.scrollTop = element.scrollHeight; });
      await page.getByText('最近上报事件').scrollIntoViewIfNeeded();
      await page.screenshot({ path: `.artifacts/operations-device-diagnostics-bottom-${viewport.width}.png`, fullPage: true });
      await page.getByText('远程联调操作').scrollIntoViewIfNeeded();
    }
    const lightOn = page.getByRole('button', { name: '打开照明' });
    const lightOff = page.getByRole('button', { name: '关闭照明' });
    const safeActions = [
      ['打开换气', 'VENTILATION_ON'], ['关闭换气', 'VENTILATION_OFF'],
      ['打开吹风', 'FAN_ON'], ['关闭吹风', 'FAN_OFF'],
      ['打开摆叶', 'SWING_ON'], ['关闭摆叶', 'SWING_OFF'],
      ['关闭取暖', 'HEAT_WEAK_OFF'], ['关闭除湿', 'DRY_OFF'],
      ['停止负载（灯不变）', 'STANDBY'],
    ];
    assert.equal(await lightOn.isEnabled(), true, 'safe action should not require a typed confirmation');
    assert.equal(await lightOff.isEnabled(), true);
    for (const [label] of safeActions) assert.equal(await page.getByRole('button', { name: label }).isEnabled(), true, `${label} should be available`);
    for (const label of ['开启弱暖', '开启强暖', '打开除湿', '设置定时']) {
      assert.equal(await page.getByRole('button', { name: label }).isDisabled(), true, `${label} must stay gated by firmware capability`);
    }
    assert.equal(await page.getByText('热保护与风机联锁待核验').count(), 2);
    assert.equal(await page.getByText('定时执行回报待核验').count(), 1);
    assert.equal(await page.getByRole('checkbox').count(), 0, 'regular commands need no checkbox');
    assert.equal(await page.getByLabel('输入设备编号以确认断开连接').isVisible(), false, 'disconnect form stays in troubleshooting');
    await lightOn.click();
    await page.getByText('发布状态未确认，请等待设备回报并核对命令记录，勿重复下发').waitFor();
    await page.getByText('打开照明发送状态未确认，请核对设备回报和命令记录，勿重复下发。').waitFor();
    assert.deepEqual(submissions, [{ intent: 'LIGHT_ON' }]);
    assert.equal(await page.locator('.ant-modal-confirm').count(), 0, 'safe command must not open a confirmation dialog');
    await page.screenshot({ path: `.artifacts/operations-device-diagnostics-${viewport.width}.png`, fullPage: true });
    assert.equal(await lightOn.isDisabled(), true, 'unconfirmed delivery must block accidental duplicate commands');
    await page.getByRole('button', { name: '已核对' }).click();
    await page.locator('.ant-modal-confirm').getByRole('button', { name: '已核对' }).click();
    await page.locator('.ant-modal-confirm').waitFor({ state: 'hidden' });
    assert.equal(await lightOn.isEnabled(), true);
    commandPublished = true;
    await lightOff.click();
    assert.equal(await lightOn.isDisabled(), true, 'published command must wait for final device result');
    await page.getByText('上一条命令尚未收到最终回报，已暂停新的控制命令').waitFor();
    commandStatus = 'APPLIED';
    await page.getByLabel('刷新设备诊断').click();
    await page.getByText('关闭照明：设备已回报命令执行成功。').waitFor();
    await lightOn.click({ trial: true });
    assert.equal(await lightOn.isEnabled(), true, 'a terminal ACK should allow the next quick test');
    for (const [label, intent] of safeActions) {
      await page.getByRole('button', { name: label }).click();
      await page.getByText(`${label}：设备已回报命令执行成功。`).waitFor();
      assert.deepEqual(submissions.at(-1), { intent }, `${label} must use the expected command`);
    }
    rejectPending = true;
    await lightOn.click();
    await page.getByText('设备已有待回报的远程联调命令，本次未下发新命令').waitFor();
    assert.equal(await lightOn.isDisabled(), true, 'known server rejection should pause until refresh');
    assert.equal(await page.getByText('上次请求结果未确认，暂不能重复下发').count(), 0, 'known rejection is not transport uncertainty');
    assert.equal(submissions.length, 2 + safeActions.length, 'known pending rejection must not enqueue another command');
    rejectPending = false;
    await page.getByRole('button', { name: '刷新回报' }).click();
    await lightOn.click({ trial: true });
    assert.equal(await lightOn.isEnabled(), true);
    rejectUnsafe = true;
    await page.getByRole('button', { name: '关闭吹风' }).click();
    await page.getByText('命令未下发：取暖运行中，不能关闭吹风').waitFor();
    await lightOn.click({ trial: true });
    assert.equal(await lightOn.isEnabled(), true, 'explicit API safety rejection must not lock controls');
    assert.equal(await page.getByText('上次请求结果未确认，暂不能重复下发').count(), 0);
    assert.equal(submissions.length, 2 + safeActions.length);
    rejectUnsafe = false;
    await page.getByText('连接排障', { exact: true }).click();
    const disconnect = page.getByRole('button', { name: '断开当前连接' });
    assert.equal(await disconnect.isDisabled(), true);
    await page.getByLabel('输入设备编号以确认断开连接').fill(deviceId);
    await page.getByLabel('断开连接原因').fill('售后现场联调测试');
    assert.equal(await disconnect.isEnabled(), true);
    await disconnect.click();
    await page.locator('.ant-modal-confirm').getByRole('button', { name: /取\s*消/ }).click();
    assert.equal(disconnects.length, 0);
    await disconnect.click();
    await page.locator('.ant-modal-confirm').getByRole('button', { name: '确认断开' }).click();
    await page.getByText('断开请求已发布，实际连接状态请以下方上报为准').waitFor();
    assert.deepEqual(disconnects, [{ confirmDeviceId: deviceId, reason: '售后现场联调测试' }]);
    diagnosticsMode = 'ERROR';
    await page.getByLabel('刷新设备诊断').click();
    await page.getByText('设备诊断暂不可用').waitFor();
    assert.equal(await lightOn.isDisabled(), true, 'stale state must not enable commands');
    diagnosticsMode = 'READONLY';
    await page.getByLabel('刷新设备诊断').click();
    await page.getByText('当前设备尚未开放远程控制').waitFor();
    assert.equal(await lightOn.isDisabled(), true, 'read-only firmware cannot be bypassed in UI');
    diagnosticsMode = 'OFFLINE';
    await page.getByLabel('刷新设备诊断').click();
    await page.getByText('当前没有可确认的在线连接，远程命令不可下发').waitFor();
    assert.equal(await lightOn.isDisabled(), true, 'offline devices must not accept commands');
    await page.locator('.ant-segmented-item', { hasText: 'AI 费用' }).click();
    await page.getByText('1 轮缺少费用记录，合计不含其未知费用').waitFor();
    await page.getByText('其中 ¥0.0100 为旧记录未分项估算，已计入总额，未重复相加。').waitFor();
    for (const stage of ['ASR', 'LLM', 'TTS']) await page.getByText(stage, { exact: true }).waitFor();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `horizontal page overflow: ${overflow}px`);
    await page.screenshot({ path: `.artifacts/operations-device-usage-${viewport.width}.png`, fullPage: true });
    await page.locator('.ant-segmented-item', { hasText: '对话记录' }).click();
    const conversation = page.locator('.ops-device-conversations');
    await conversation.getByText('今天心情怎么样？').waitFor();
    await conversation.getByText('今天心情不错，我们聊聊天。').waitFor();
    await conversation.getByText('设备播报完成').waitFor();
    await conversation.getByText('ASR 识别').waitFor();
    await conversation.getByText('510 ms').waitFor();
    await conversation.getByText('¥0.007123').waitFor();
    await conversation.getByText('设备播放 1234 ms').waitFor();
    await page.screenshot({ path: `.artifacts/operations-device-conversations-${viewport.width}.png`, fullPage: true });
    if (viewport.width < 700) {
      const drawerBody = page.locator('.ops-device-drawer .ant-drawer-body');
      const drawerWidthOverflow = await drawerBody.evaluate((element) => element.scrollWidth - element.clientWidth);
      assert.ok(drawerWidthOverflow <= 1, `conversation drawer horizontal overflow: ${drawerWidthOverflow}px`);
    }
    await conversation.locator('.ops-device-conversation-pages').getByTitle('2').click();
    await conversation.getByText('再讲一个笑话。').waitFor();
    await conversation.getByText('未检索到播放回报').waitFor();
    await conversation.getByText('估算费用 未调用').waitFor();
    await conversation.getByText('该轮估算费用 ¥0.0007（未完全统计）').waitFor();
    historyError = true;
    await conversation.getByLabel('刷新对话记录').click();
    await conversation.getByText('对话记录加载失败').waitFor();
    historyError = false;
    await conversation.getByLabel('刷新对话记录').click();
    await conversation.getByText('再讲一个笑话。').waitFor();
    await page.locator('.ops-device-drawer .ant-drawer-close').click();
    await page.getByLabel('搜索设备').fill(simulatorId);
    await page.getByRole('button', { name: '云端模拟设备' }).waitFor();
    await page.getByRole('button', { name: '云端模拟设备' }).click();
    await page.getByText('模拟设备 · 只读').waitFor();
    assert.equal(await page.getByLabel('设备信息视图').count(), 0, 'simulator must not expose operational tabs');
    assert.equal(await page.getByRole('button', { name: '编辑档案' }).count(), 0, 'simulator profile must remain read-only');
    await page.locator('.ops-device-drawer .ant-drawer-close').click();
    role = 'REVIEWER';
    await page.reload();
    await page.getByRole('button', { name: '联调测试设备' }).waitFor();
    await page.locator('.ops-device-list-shell').getByRole('button', { name: /查看/ }).click();
    await page.getByText('设备详情', { exact: true }).waitFor();
    assert.equal(await page.getByText('设备联调', { exact: true }).count(), 0, 'restricted views should not be offered to non-admin users');
    assert.equal(await page.getByRole('button', { name: '打开照明' }).count(), 0);
    assert.deepEqual(failures, []);
    await context.close();
  }
  console.log('Device diagnostics and usage UI passed with fully intercepted fixtures.');
} finally {
  if (browser) await browser.close();
  server.kill();
}
