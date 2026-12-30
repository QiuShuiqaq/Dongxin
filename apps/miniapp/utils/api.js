const ROOT = '/api/consumer/v1';
const SESSION_KEY = 'dongxin.consumer.session.v1';
const DEVICE_KEY = 'dongxin.consumer.device.v1';
const AI_CONVERSATION_KEY = 'dongxin.consumer.ai.conversation.v1';

let loginPromise = null;

function config() {
  const values = getApp().globalData;
  const baseUrl = String(values.apiBaseUrl || '').trim().replace(/\/$/, '');
  const isLocal = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(baseUrl);
  if (!/^https:\/\/[^/]+$/i.test(baseUrl) && !isLocal) {
    throw new Error('请配置有效的 HTTPS 服务地址');
  }
  return { baseUrl, localDevLogin: values.localDevLogin === true && isLocal };
}

function storedSession() {
  try {
    const session = wx.getStorageSync(SESSION_KEY);
    if (session && session.token && Date.parse(session.expiresAt) > Date.now() + 30_000) return session;
  } catch (_error) {
    // Storage may be unavailable in some development tools.
  }
  return null;
}

function clearSession() {
  try { wx.removeStorageSync(SESSION_KEY); } catch (_error) { /* no-op */ }
}

function rawRequest(path, options = {}, token = '') {
  let baseUrl;
  try { baseUrl = config().baseUrl; } catch (error) { return Promise.reject(error); }
  return new Promise((resolve, reject) => {
    wx.request({
      url: `${baseUrl}${path}`,
      method: options.method || 'GET',
      data: options.data,
      timeout: options.timeout || 12_000,
      header: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {})
      },
      success(response) {
        if (response.statusCode >= 200 && response.statusCode < 300) {
          resolve(response.data);
          return;
        }
        const error = new Error(response.data?.error?.message || response.data?.message || `请求失败 (${response.statusCode})`);
        error.statusCode = response.statusCode;
        reject(error);
      },
      fail(error) { reject(new Error(error.errMsg || '网络连接失败')); }
    });
  });
}

function wechatCode() {
  return new Promise((resolve, reject) => {
    wx.login({
      success(result) { result.code ? resolve(result.code) : reject(new Error('微信登录未返回授权码')); },
      fail(error) { reject(new Error(error.errMsg || '微信登录失败')); }
    });
  });
}

async function ensureSession(force = false) {
  if (!force) {
    const session = storedSession();
    if (session) return session;
  }
  if (loginPromise) return loginPromise;
  loginPromise = (async () => {
    const { localDevLogin } = config();
    const session = localDevLogin
      ? await rawRequest(`${ROOT}/auth/dev`, { method: 'POST', data: { devUserId: 'miniapp-local-preview' } })
      : await rawRequest(`${ROOT}/auth/wechat`, { method: 'POST', data: { code: await wechatCode() } });
    if (!session?.token || !session?.expiresAt) throw new Error('登录响应不完整');
    wx.setStorageSync(SESSION_KEY, session);
    return session;
  })().finally(() => { loginPromise = null; });
  return loginPromise;
}

async function request(path, options = {}) {
  const session = await ensureSession();
  try {
    return await rawRequest(`${ROOT}${path}`, options, session.token);
  } catch (error) {
    if (error.statusCode !== 401) throw error;
    clearSession();
    const refreshed = await ensureSession(true);
    return rawRequest(`${ROOT}${path}`, options, refreshed.token);
  }
}

function selectedDeviceId() {
  try { return wx.getStorageSync(DEVICE_KEY) || getApp().globalData.selectedDeviceId || ''; }
  catch (_error) { return getApp().globalData.selectedDeviceId || ''; }
}

function selectDevice(deviceId) {
  getApp().globalData.selectedDeviceId = deviceId;
  wx.setStorageSync(DEVICE_KEY, deviceId);
}

async function getDevices() {
  const result = await request('/devices');
  return result.items || [];
}

async function getDeviceOverview() {
  const devices = await getDevices();
  let deviceId = selectedDeviceId();
  if (!devices.some((item) => (item.deviceId || item.id) === deviceId)) {
    deviceId = devices[0]?.deviceId || devices[0]?.id || '';
    if (deviceId) selectDevice(deviceId);
  }
  if (!deviceId) return { devices, deviceId: '', device: null, state: null, connection: null, commandCapabilities: {} };
  const detail = await request(`/devices/${encodeURIComponent(deviceId)}/state`);
  return { devices, deviceId, ...detail };
}

function requireSelectedDevice() {
  const deviceId = selectedDeviceId();
  if (!deviceId) throw new Error('请先添加设备');
  return encodeURIComponent(deviceId);
}

function getMe() { return request('/me'); }
function updateProfile(displayName) { return request('/me', { method: 'PATCH', data: { displayName } }); }
function getProactiveSettings() { return request(`/devices/${requireSelectedDevice()}/proactive`); }
function updateProactiveSettings(settings) {
  return request(`/devices/${requireSelectedDevice()}/proactive`, { method: 'PATCH', data: settings });
}
function sendDeviceCommand(intent, slots = {}) {
  const data = { intent };
  if (Object.keys(slots).length) data.slots = slots;
  return request(`/devices/${requireSelectedDevice()}/commands`, {
    method: 'POST', data
  });
}
function getDeviceCommand(commandId) {
  return request(`/devices/${requireSelectedDevice()}/commands/${encodeURIComponent(commandId)}`);
}
function runVoiceTurn(text) {
  const deviceId = selectedDeviceId();
  let conversationId = '';
  try {
    const stored = wx.getStorageSync(AI_CONVERSATION_KEY);
    if (stored?.deviceId === deviceId && typeof stored.conversationId === 'string') conversationId = stored.conversationId;
  } catch (_error) { /* Storage may be unavailable in development tools. */ }
  const data = conversationId ? { text, conversationId } : { text };
  return request(`/devices/${requireSelectedDevice()}/ai/turn`, { method: 'POST', data, timeout: 30_000 }).then((result) => {
    if (result?.conversationId) {
      try { wx.setStorageSync(AI_CONVERSATION_KEY, { deviceId, conversationId: result.conversationId }); } catch (_error) { /* no-op */ }
    }
    return result;
  });
}
function queryKnowledge(question) {
  return request(`/devices/${requireSelectedDevice()}/help/ask`, { method: 'POST', data: { question }, timeout: 20_000 });
}
function claimDevice(deviceId, claimCode) {
  return request('/devices/claim', { method: 'POST', data: { deviceId, claimCode } });
}
function previewClaimScene(scene) {
  return request('/devices/claim/preview', { method: 'POST', data: { scene } });
}
function claimDeviceScene(scene) {
  return request('/devices/claim', { method: 'POST', data: { scene } });
}
function getFamilyMembers() { return request(`/devices/${requireSelectedDevice()}/members`); }
function createInvitation() { return request(`/devices/${requireSelectedDevice()}/invitations`, { method: 'POST' }); }
function redeemInvitation(code) { return request('/invitations/redeem', { method: 'POST', data: { code } }); }
function removeFamilyMember(userId) {
  return request(`/devices/${requireSelectedDevice()}/members/${encodeURIComponent(userId)}`, { method: 'DELETE' });
}
function leaveFamily() {
  return request(`/devices/${requireSelectedDevice()}/membership`, { method: 'DELETE' });
}

module.exports = {
  claimDevice, claimDeviceScene, clearSession, createInvitation, ensureSession, getDeviceCommand, getDeviceOverview,
  getDevices, getFamilyMembers, getMe, getProactiveSettings, leaveFamily, queryKnowledge, redeemInvitation,
  previewClaimScene, removeFamilyMember, request, runVoiceTurn, selectDevice, selectedDeviceId, sendDeviceCommand,
  updateProfile, updateProactiveSettings
};
