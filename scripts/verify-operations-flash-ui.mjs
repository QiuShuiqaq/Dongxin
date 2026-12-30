import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';

// All operations and loopback requests are intercepted. This script cannot access a COM port.
const port = 4021;
const deviceId = 'DX-FLASH-UI-001';
const token = 'ab'.repeat(32);
const device = { id: deviceId, name: '烧录界面测试', status: 'ONLINE', protocol: 'MQTT',
  model: 'DX-AI-BATH-C3-LICHUANG-AUDIO', firmwareVersion: 'pilot', updatedAt: '2026-11-13T01:00:00Z' };
const consoleData = {
  environment: 'LOCAL_PREPRODUCTION', devices: [device], recentCommands: [], recentEvents: [], alerts: [], auditLogs: [], products: [], knowledgeDocuments: [],
  knowledgeStats: { published: 0, review: 0, drafts: 0, archived: 0 }, logCount: 0, providers: [], proactiveSettings: {},
  mqtt: { enabled: true, connected: true, brokerUrl: 'mqtts://test.invalid' },
  metrics: { totalDevices: 1, onlineDevices: 1, faultDevices: 0, openAlerts: 0, completedCommands: 0, commandSuccessRate: 100 },
  productionReadiness: { database: 'TEST', pilotDeviceCount: 1, pilotDeviceLimit: 1, mqtt: 'TEST', authentication: 'TEST', deployment: 'TEST' },
};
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
  browser = await chromium.launch({ headless: true,
    ...(existsSync(edgePath) ? { executablePath: edgePath } : {}) });
  await mkdir('.artifacts', { recursive: true });
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport, locale: 'zh-CN' });
    const submissions = [];
    let localCalls = 0;
    let localIdentity = deviceId;
    const failures = [];
    page.on('pageerror', (error) => failures.push(error.message));
    await page.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.hostname === '127.0.0.1' && url.port === '3066') {
        localCalls++;
        if (request.method() === 'OPTIONS') return route.fulfill({ status: 204,
          headers: { 'Access-Control-Allow-Origin': `http://127.0.0.1:${port}`,
            'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
            'Access-Control-Allow-Headers': 'Authorization,Content-Type',
            'Access-Control-Allow-Private-Network': 'true' } });
        assert.equal(request.headers().authorization, `Bearer ${token}`);
        if (url.pathname === '/api/flash/config') return route.fulfill({ json: {
          deviceId: localIdentity, model: device.model, privateHeaderPresent: true, boardId: 'lichuang-c3-audio',
          gateway: 'https://api.zjdongxin.net', mqtt: 'mqtts://api.zjdongxin.net:8883', controlStage: 0,
          profiles: ['CLOUD_BUILD_FLASH', 'PROVISION_BUILD_FLASH', 'CLOUD_DIAGNOSTIC_BUILD_FLASH'],
          profileControlStages: { CLOUD_BUILD_FLASH: 0, PROVISION_BUILD_FLASH: 0, CLOUD_DIAGNOSTIC_BUILD_FLASH: 2 },
        } });
        if (url.pathname === '/api/jobs/current') return route.fulfill({ json: null });
        if (url.pathname === '/api/ports') return route.fulfill({ json: [{ path: 'COM5', manufacturer: 'Fixture', serialNumber: null }] });
        if (url.pathname === '/api/jobs' && request.method() === 'POST') {
          submissions.push(request.postDataJSON());
          return route.fulfill({ json: { id: 'flash-fixture', action: 'CLOUD_DIAGNOSTIC_BUILD_FLASH', boardId: 'lichuang-c3-audio',
            port: 'COM5', status: 'SUCCEEDED', startedAt: new Date().toISOString(), logs: [] } });
        }
        throw new Error(`Unexpected local request: ${request.method()} ${url.pathname}`);
      }
      if (url.pathname === '/api/auth/session') return route.fulfill({ json: { mode: 'ENABLED', user: { username: 'fixture', displayName: '管理员', role: 'ADMIN' } } });
      if (url.pathname === '/api/operations/console') return route.fulfill({ json: consoleData });
      if (url.pathname === '/api/operations/devices') return route.fulfill({ json: { items: [device], total: 1, page: 1 } });
      if (url.pathname === `/api/operations/devices/${deviceId}`) return route.fulfill({ json: { device, lastReport: null, recentEvents: [], recentCommands: [] } });
      if (url.pathname.startsWith('/api/')) {
        failures.push(`Unexpected API request: ${request.method()} ${url.pathname}`);
        return route.abort();
      }
      return route.continue();
    });
    await page.goto(`http://127.0.0.1:${port}/#firmware`);
    await page.getByLabel('选择固件烧录设备').click();
    await page.getByText(`烧录界面测试 · ${deviceId}`).last().click();
    await page.getByText('本机固件烧录').waitFor();
    assert.equal(localCalls, 0);
    await page.getByLabel('本机配对令牌').fill(token);
    await page.getByRole('button', { name: '配对本机助手' }).click();
    await page.getByText('DX-FLASH-UI-001').first().waitFor();
    assert.equal(await page.getByRole('button', { name: '构建并烧录' }).isDisabled(), true);
    await page.getByLabel('固件类型').click();
    await page.getByText('云端联调固件（可控制受限负载）').last().click();
    await page.getByRole('button', { name: '检测串口' }).click();
    await page.getByLabel('当前电脑串口').click();
    await page.getByText('COM5 · Fixture').click();
    await page.getByLabel('输入设备编号确认烧录').fill(deviceId);
    await page.getByRole('checkbox', { name: '已在现场确认开发板、供电和负载安全' }).check();
    await page.keyboard.press('Escape');
    await page.screenshot({ path: `.artifacts/ops-flash-${viewport.width}.png`, fullPage: true });
    assert.equal(await page.getByRole('button', { name: '构建并烧录' }).isEnabled(), true);
    await page.getByRole('button', { name: '构建并烧录' }).click();
    const dialog = page.locator('.ant-modal-confirm');
    await page.waitForTimeout(200);
    if (!await dialog.count()) throw new Error(`Flash confirmation missing: ${JSON.stringify(failures)}; body=${await page.locator('body').innerText()}`);
    await dialog.getByRole('button', { name: /取\s*消/ }).click();
    assert.equal(submissions.length, 0);
    await page.getByRole('button', { name: '构建并烧录' }).click();
    await dialog.getByRole('button', { name: /确认烧录/ }).click();
    assert.equal(submissions.length, 1);
    assert.deepEqual(submissions[0], { action: 'CLOUD_DIAGNOSTIC_BUILD_FLASH', boardId: 'lichuang-c3-audio', port: 'COM5',
      confirmDeviceId: deviceId, confirmPort: 'COM5', operatorConfirmedOnsite: true });
    localIdentity = 'DX-OTHER-001';
    await page.getByRole('button', { name: '刷新状态' }).click();
    await page.getByText('本机固件身份与所选云端设备不一致，已禁止烧录。').waitFor();
    assert.equal(await page.getByRole('button', { name: '构建并烧录' }).isDisabled(), true);
    assert.deepEqual(failures, []);
    await page.close();
  }
  console.log('Operations firmware flash UI passed on desktop and mobile with fully intercepted requests.');
} finally {
  await browser?.close();
  if (server.exitCode === null) server.kill();
}
