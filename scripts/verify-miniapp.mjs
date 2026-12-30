import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const api = require('../apps/miniapp/utils/api.js');
const { parseDeviceQr } = require('../apps/miniapp/utils/qr.js');
const config = { apiBaseUrl: 'https://api.example.test', localDevLogin: false, selectedDeviceId: '' };
globalThis.getApp = () => ({ globalData: config });

function mockWx(respond) {
  const store = {};
  const calls = [];
  globalThis.wx = {
    getStorageSync: (key) => store[key],
    setStorageSync: (key, value) => { store[key] = value; },
    removeStorageSync: (key) => { delete store[key]; },
    login: ({ success }) => success({ code: 'wechat-code' }),
    request: (options) => {
      const call = {
        path: new URL(options.url).pathname,
        method: options.method,
        data: options.data,
        authorization: options.header.authorization
      };
      calls.push(call);
      const result = respond(call);
      if (result instanceof Error) options.fail({ errMsg: result.message });
      else options.success({ statusCode: result.statusCode || 200, data: result.data });
    }
  };
  return calls;
}

const session = { token: 'consumer-session', expiresAt: new Date(Date.now() + 60_000).toISOString(), user: { userId: 'u1' } };

test('missing HTTPS API URL rejects before a network request', async () => {
  config.apiBaseUrl = '';
  const calls = mockWx(() => ({ data: session }));
  await assert.rejects(api.getDeviceOverview(), /HTTPS 服务地址/);
  assert.equal(calls.length, 0);
  config.apiBaseUrl = 'https://api.example.test';
});

test('device overview uses WeChat consumer auth and ownership-scoped endpoints', async () => {
  const calls = mockWx((call) => {
    if (call.path.endsWith('/auth/wechat')) return { data: session };
    if (call.path.endsWith('/devices')) return { data: { items: [{ deviceId: 'DX-001', role: 'OWNER' }] } };
    return { data: { device: { id: 'DX-001', role: 'OWNER' }, state: { activeModes: [] }, connection: { status: 'ONLINE' } } };
  });
  const overview = await api.getDeviceOverview();
  assert.equal(overview.deviceId, 'DX-001');
  assert.equal(overview.device.role, 'OWNER');
  assert.deepEqual(calls.map((call) => call.path), [
    '/api/consumer/v1/auth/wechat', '/api/consumer/v1/devices', '/api/consumer/v1/devices/DX-001/state'
  ]);
  assert.equal(calls[1].authorization, 'Bearer consumer-session');
  assert.equal(calls[0].data.code, 'wechat-code');
});

test('commands and private text chat never call employee or device-simulation APIs', async () => {
  const calls = mockWx((call) => {
    if (call.path.endsWith('/auth/wechat')) return { data: session };
    if (call.path.endsWith('/commands')) return { data: { commandId: 'cmd-1', status: 'QUEUED' } };
    return { data: { replyText: '你好。' } };
  });
  api.selectDevice('DX-001');
  const queued = await api.sendDeviceCommand('LIGHT_ON');
  const chat = await api.runVoiceTurn('你好');
  assert.equal(queued.status, 'QUEUED');
  assert.equal(chat.replyText, '你好。');
  assert.deepEqual(calls.slice(1).map((call) => call.path), [
    '/api/consumer/v1/devices/DX-001/commands', '/api/consumer/v1/devices/DX-001/ai/turn'
  ]);
  assert.deepEqual(calls[1].data, { intent: 'LIGHT_ON' });
});

test('family invitation and knowledge requests use consumer endpoints', async () => {
  const calls = mockWx((call) => {
    if (call.path.endsWith('/auth/wechat')) return { data: session };
    if (call.path.endsWith('/invitations')) return { data: { code: 'invite-one', expiresAt: new Date().toISOString() } };
    return { data: { answer: '请查看说明书。', hits: [] } };
  });
  api.selectDevice('DX-001');
  const invitation = await api.createInvitation();
  const help = await api.queryKnowledge('怎么清洁？');
  assert.equal(invitation.code, 'invite-one');
  assert.equal(help.answer, '请查看说明书。');
  assert.deepEqual(calls.slice(1).map((call) => call.path), [
    '/api/consumer/v1/devices/DX-001/invitations', '/api/consumer/v1/devices/DX-001/help/ask'
  ]);
});

test('timer, profile, and membership requests match strict consumer payloads', async () => {
  const calls = mockWx((call) => {
    if (call.path.endsWith('/auth/wechat')) return { data: session };
    return { data: { status: 'QUEUED' } };
  });
  api.selectDevice('DX-001');
  await api.sendDeviceCommand('SET_TIMER', { durationMinutes: 30 });
  await api.updateProfile('小东家人');
  await api.leaveFamily();
  assert.deepEqual(calls[1].data, { intent: 'SET_TIMER', slots: { durationMinutes: 30 } });
  assert.deepEqual(calls[2].data, { displayName: '小东家人' });
  assert.equal(calls[3].method, 'DELETE');
  assert.equal(calls[3].path, '/api/consumer/v1/devices/DX-001/membership');
});

test('expired consumer token refreshes through WeChat without admin credentials', async () => {
  let meCalls = 0;
  const calls = mockWx((call) => {
    if (call.path.endsWith('/auth/wechat')) return { data: session };
    if (call.path.endsWith('/me') && meCalls++ === 0) return { statusCode: 401, data: { error: { message: 'expired' } } };
    return { data: { user: { id: 'u1', displayName: '家人' } } };
  });
  const result = await api.getMe();
  assert.equal(result.user.displayName, '家人');
  assert.deepEqual(calls.map((call) => call.path), [
    '/api/consumer/v1/auth/wechat', '/api/consumer/v1/me',
    '/api/consumer/v1/auth/wechat', '/api/consumer/v1/me'
  ]);
});

test('QR parser accepts explicit claim formats and rejects incomplete codes', () => {
  const claimCode = 'abcdefghijklmnopqrstuvwx';
  assert.deepEqual(parseDeviceQr(`DXBATH:1:DX-001:${claimCode}`), { deviceId: 'DX-001', claimCode });
  assert.deepEqual(parseDeviceQr(`{"v":1,"deviceId":"DX-001","claimCode":"${claimCode}"}`), {
    deviceId: 'DX-001', claimCode
  });
  assert.deepEqual(parseDeviceQr(`https://example.test/bind?deviceId=DX-001&claimCode=${claimCode}`), {
    deviceId: 'DX-001', claimCode
  });
  assert.throws(() => parseDeviceQr('DXBATH:1:DX-001:'), /二维码/);
  assert.deepEqual(parseDeviceQr(JSON.stringify({ v: 2, deviceId: 'DX-001', claimCode,
    setupSsid: 'DX-SETUP-ABC123', setupPassword: 'test-password-123' })), {
    deviceId: 'DX-001', claimCode, setupSsid: 'DX-SETUP-ABC123', setupPassword: 'test-password-123'
  });
  assert.throws(() => parseDeviceQr(JSON.stringify({ v: 2, deviceId: 'DX-001', claimCode,
    setupSsid: 'home-wifi', setupPassword: '123456789012' })), /配网信息/);
});

function onboardingPage() {
  let definition;
  globalThis.Page = (page) => { definition = page; };
  const path = require.resolve('../apps/miniapp/pages/onboarding/index.js');
  delete require.cache[path];
  require(path);
  const page = { ...definition, data: { ...definition.data }, setData(patch) { Object.assign(this.data, patch); } };
  wx.showToast = () => {};
  wx.switchTab = () => {};
  return page;
}

test('external WeChat scene previews and claims once without exposing its credential in page data', async () => {
  const scene = 'abcdefghijklmnopqrstuvwx';
  const calls = mockWx((call) => {
    if (call.path.endsWith('/auth/wechat')) return { data: session };
    if (call.path.endsWith('/claim/preview')) return { data: { deviceId: 'DX-001', name: '浴室浴霸', model: 'DX' } };
    return { data: { deviceId: 'DX-001', role: 'OWNER' } };
  });
  const page = onboardingPage();
  await page.onLoad({ scene: encodeURIComponent(scene) });
  assert.equal(page.data.deviceId, 'DX-001');
  assert.equal(page.data.deviceName, '浴室浴霸');
  assert.equal(page.data.hasClaimScene, true);
  assert.equal(JSON.stringify(page.data).includes(scene), false);
  assert.equal(calls.some((call) => call.path.endsWith('/devices/claim')), false);
  await page.claim();
  assert.deepEqual(calls.filter((call) => call.path.includes('/claim')).map(({ path, data }) => ({ path, data })), [
    { path: '/api/consumer/v1/devices/claim/preview', data: { scene } },
    { path: '/api/consumer/v1/devices/claim', data: { scene } }
  ]);
  assert.equal(page._claimScene, '');
});

test('invalid or rejected scenes cannot be claimed and errors do not reflect a secret', async () => {
  const secret = 'abcdefghijklmnopqrstuvwx';
  const calls = mockWx((call) => call.path.endsWith('/auth/wechat')
    ? { data: session }
    : { statusCode: 404, data: { error: { message: `invalid ${secret}` } } });
  const page = onboardingPage();
  await page.onLoad({ scene: '%E0%A4%A' });
  assert.equal(calls.length, 0);
  assert.equal(page.data.hasClaimScene, false);
  await page.onLoad({ scene: secret });
  assert.equal(page.data.hasClaimScene, false);
  assert.equal(page.data.sceneError.includes(secret), false);
  await page.claim();
  assert.equal(calls.some((call) => call.path.endsWith('/devices/claim')), false);
});

test('a complete device QR supersedes an unfinished scene preview', async () => {
  let finishPreview;
  const original = api.previewClaimScene;
  api.previewClaimScene = () => new Promise((resolve) => { finishPreview = resolve; });
  mockWx(() => ({ data: session }));
  const page = onboardingPage();
  try {
    const preview = page.onLoad({ scene: 'abcdefghijklmnopqrstuvwx' });
    page.acceptQr('DXBATH:1:DX-NEW:zyxwvutsrqponmlkjihgfedc');
    finishPreview({ deviceId: 'DX-OLD', name: '旧设备' });
    await preview;
    assert.equal(page.data.deviceId, 'DX-NEW');
    assert.equal(page._claimScene, '');
    assert.equal(page.data.hasClaimScene, false);
    assert.equal(page.data.previewing, false);
  } finally { api.previewClaimScene = original; }
});

function preparedProvisioningPage() {
  const calls = mockWx(() => { throw new Error('Wi-Fi credentials must not reach cloud APIs'); });
  const page = onboardingPage();
  page.setData({ setupSsid: 'DX-SETUP-ABC123', setupPassword: 'device-pop-12345',
    wifiSsid: '家庭网络', wifiPassword: 'home-secret-123' });
  return { page, calls };
}

test('BLE onboarding requires an explicit device confirmation and never sends Wi-Fi credentials to cloud', async () => {
  const { page, calls } = preparedProvisioningPage();
  let supplied;
  page._bleClient = {
    async provisionWifi(options) {
      supplied = options;
      options.onStatus('SECURING');
      assert.equal(page.data.bleStatus, '正在验证设备并建立安全连接');
      options.onStatus('raw home-secret-123');
      assert.equal(page.data.bleStatus.includes('home-secret'), false);
      return { connected: true, deviceName: 'DX-BLE-ABC123' };
    },
    cancelProvisioning() {}
  };
  await page.startBleProvisioning();
  assert.equal(supplied.setupSsid, 'DX-SETUP-ABC123');
  assert.equal(supplied.wifiPassword, 'home-secret-123');
  assert.equal(page.data.wifiConnected, true);
  assert.match(page.data.bleStatus, /确认云端在线/);
  assert.equal(page.data.wifiPassword, '');
  assert.equal(page.data.setupPassword, '');
  assert.equal(calls.length, 0);
});

test('unverified BLE success remains a failure and a clean retry can succeed', async () => {
  const { page } = preparedProvisioningPage();
  let attempts = 0;
  page._bleClient = { async provisionWifi() { return ++attempts === 1 ? {} : { connected: true }; }, cancelProvisioning() {} };
  await page.startBleProvisioning();
  assert.equal(page.data.wifiConnected, false);
  assert.ok(page.data.bleError);
  assert.equal(page.data.wifiPassword, '');
  page.changeWifiPassword({ detail: { value: 'correct-secret' } });
  await page.startBleProvisioning();
  assert.equal(attempts, 2);
  assert.equal(page.data.wifiConnected, true);
});

test('leaving BLE onboarding cancels active work and rejects stale completion', async () => {
  const { page } = preparedProvisioningPage();
  let finish;
  let progress;
  let cancellations = 0;
  page._bleClient = {
    provisionWifi({ onStatus }) { progress = onStatus; return new Promise((resolve) => { finish = resolve; }); },
    cancelProvisioning() { cancellations++; }
  };
  const pending = page.startBleProvisioning();
  await page.startBleProvisioning();
  assert.equal(page.data.provisioning, true);
  page.onHide();
  assert.equal(cancellations, 1);
  assert.equal(page.data.wifiPassword, '');
  progress('VERIFYING');
  finish({ connected: true });
  await pending;
  assert.equal(page.data.provisioning, false);
  assert.equal(page.data.wifiConnected, false);
  assert.equal(page.data.bleStatus, '已停止配网，可重新开始');
});

test('BLE errors do not expose credentials or silently switch to unencrypted provisioning', async () => {
  const { page } = preparedProvisioningPage();
  page._bleClient = { async provisionWifi() { throw new Error('home-secret-123 device-pop-12345'); }, cancelProvisioning() {} };
  await page.startBleProvisioning();
  assert.equal(page.data.bleError.includes('secret'), false);
  assert.equal(page.data.bleError.includes('pop'), false);
  assert.equal(page.data.setupMode, 'BLE');
  assert.equal(page.data.wifiConnected, false);
});

test('reading current Wi-Fi fills only a household SSID and supports manual fallback', () => {
  const { page } = preparedProvisioningPage();
  wx.startWifi = ({ success }) => success();
  wx.getConnectedWifi = ({ success }) => success({ wifi: { SSID: 'Home-2.4G' } });
  page.readCurrentWifi();
  assert.equal(page.data.wifiSsid, 'Home-2.4G');
  wx.getConnectedWifi = ({ success }) => success({ wifi: { SSID: 'DX-SETUP-ABC123' } });
  page.readCurrentWifi();
  assert.equal(page.data.wifiSsid, 'Home-2.4G');
});
