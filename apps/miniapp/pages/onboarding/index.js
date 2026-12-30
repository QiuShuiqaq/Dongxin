const api = require('../../utils/api');
const { parseDeviceQr } = require('../../utils/qr');

const SETUP_URL = 'http://192.168.4.1';

Page({
  data: {
    deviceId: '',
    deviceName: '',
    deviceModel: '',
    hasClaimScene: false,
    previewing: false,
    sceneError: '',
    claimCode: '',
    setupSsid: '',
    setupPassword: '',
    setupMode: 'BLE',
    wifiSsid: '',
    wifiPassword: '',
    bleStatus: '',
    bleError: '',
    provisioning: false,
    wifiConnected: false,
    wifiStatus: '',
    binding: false,
    connecting: false
  },

  onLoad(options) {
    if (options.scene) {
      return this.previewScene(options.scene);
    } else if (options.deviceId && options.claimCode) {
      this.setData({ deviceId: options.deviceId, claimCode: options.claimCode });
    }
  },

  async previewScene(encodedScene) {
    const revision = this._previewRevision = (this._previewRevision || 0) + 1;
    this._claimScene = '';
    this.setData({ previewing: true, sceneError: '', hasClaimScene: false, deviceId: '', claimCode: '' });
    try {
      const scene = decodeURIComponent(encodedScene);
      if (!/^[A-Za-z0-9_-]{24}$/.test(scene)) throw new Error('INVALID_SCENE');
      const device = await api.previewClaimScene(scene);
      if (revision !== this._previewRevision) return;
      this._claimScene = scene;
      this.setData({ deviceId: device.deviceId, deviceName: device.name || device.deviceId,
        deviceModel: device.model || '', hasClaimScene: true });
    } catch (_error) {
      if (revision !== this._previewRevision) return;
      this.setData({ sceneError: '设备码无法使用，请确认网络后重新扫码，或联系设备主人。' });
    } finally {
      if (revision === this._previewRevision) this.setData({ previewing: false });
    }
  },

  clearClaimScene() {
    this._previewRevision = (this._previewRevision || 0) + 1;
    this._claimScene = '';
    this.setData({ hasClaimScene: false, previewing: false, sceneError: '', deviceName: '', deviceModel: '' });
  },

  onUnload() {
    this._previewRevision = (this._previewRevision || 0) + 1;
    this._claimScene = '';
    this.cancelBleProvisioning(false);
  },

  onHide() { this.cancelBleProvisioning(); },

  acceptQr(value) {
    try {
      const { deviceId, claimCode, setupSsid = '', setupPassword = '' } = parseDeviceQr(value);
      this.cancelBleProvisioning();
      this.clearClaimScene();
      this.setData({ deviceId, claimCode, setupSsid, setupPassword, wifiConnected: false, bleStatus: '', bleError: '' });
      wx.showToast({ title: '已识别设备', icon: 'success' });
    } catch (error) {
      wx.showToast({ title: error.message || '无法识别二维码', icon: 'none' });
    }
  },

  scanDevice() {
    wx.scanCode({
      onlyFromCamera: true,
      scanType: ['qrCode'],
      success: (result) => this.acceptQr(result.result),
      fail: (error) => {
        if (!String(error.errMsg || '').includes('cancel')) wx.showToast({ title: '扫码失败，请重试', icon: 'none' });
      }
    });
  },

  changeDeviceId(event) { this.clearClaimScene(); this.setData({ deviceId: event.detail.value.trim() }); },
  changeClaimCode(event) { this.clearClaimScene(); this.setData({ claimCode: event.detail.value.trim() }); },
  changeSetupSsid(event) { this.setData({ setupSsid: event.detail.value.trim() }); },
  changeSetupPassword(event) { this.setData({ setupPassword: event.detail.value }); },
  changeWifiSsid(event) { this.setData({ wifiSsid: event.detail.value }); },
  changeWifiPassword(event) { this.setData({ wifiPassword: event.detail.value }); },

  changeSetupMode(event) {
    if (this.data.provisioning || this.data.connecting) return;
    this.setData({ setupMode: event.currentTarget.dataset.mode, bleError: '' });
  },

  readCurrentWifi() {
    wx.startWifi({
      success: () => wx.getConnectedWifi({
        success: ({ wifi }) => {
          if (wifi?.SSID && !wifi.SSID.startsWith('DX-SETUP-')) this.setData({ wifiSsid: wifi.SSID });
          else wx.showToast({ title: '请填写家庭 Wi-Fi 名称', icon: 'none' });
        },
        fail: () => wx.showToast({ title: '无法读取，请手动填写 Wi-Fi 名称', icon: 'none' })
      }),
      fail: () => wx.showToast({ title: '无法读取，请手动填写 Wi-Fi 名称', icon: 'none' })
    });
  },

  bleClient() { return this._bleClient || require('../../utils/bleProvisioning'); },

  async startBleProvisioning() {
    if (this.data.provisioning || this.data.connecting || this.data.binding) return;
    const { setupSsid, setupPassword, wifiSsid, wifiPassword } = this.data;
    if (!/^DX-SETUP-[A-Fa-f0-9]{6}$/.test(setupSsid) || setupPassword.length < 12 || !wifiSsid) {
      wx.showToast({ title: '请填写设备配网信息和家庭 Wi-Fi', icon: 'none' });
      return;
    }
    const revision = this._bleRevision = (this._bleRevision || 0) + 1;
    this.setData({ provisioning: true, wifiConnected: false, bleError: '', bleStatus: '正在准备蓝牙连接' });
    try {
      const result = await this.bleClient().provisionWifi({
        setupSsid, setupPassword, wifiSsid, wifiPassword,
        onStatus: (status) => {
          if (revision !== this._bleRevision) return;
          const labels = {
            SCANNING: '正在寻找设备，请保持手机靠近浴霸',
            CONNECTING: '正在连接设备',
            SECURING: '正在验证设备并建立安全连接',
            SENDING: '正在安全传送家庭 Wi-Fi 配置',
            CONNECTING_WIFI: '设备正在连接家庭 Wi-Fi',
            VERIFYING: '正在等待设备确认网络'
          };
          // Only approved status labels may reach the UI; raw transport errors can contain secrets.
          if (labels[status]) this.setData({ bleStatus: labels[status] });
        }
      });
      if (revision !== this._bleRevision) return;
      if (result?.connected !== true) throw new Error('WIFI_NOT_CONFIRMED');
      this.setData({ wifiConnected: true, bleStatus: '家庭 Wi-Fi 已连接。完成绑定后，请在设备页确认云端在线。', setupPassword: '' });
    } catch (_error) {
      if (revision !== this._bleRevision) return;
      this.setData({ bleStatus: '', bleError: '蓝牙配网未完成。请检查手机蓝牙权限、设备配网状态和 Wi-Fi 密码后重试，也可使用热点配网。' });
    } finally {
      if (revision === this._bleRevision) this.setData({ provisioning: false, wifiPassword: '' });
    }
  },

  cancelBleProvisioning(updateView = true) {
    this._bleRevision = (this._bleRevision || 0) + 1;
    if (this.data.provisioning) {
      try {
        const cancellation = this.bleClient().cancelProvisioning();
        if (cancellation?.catch) cancellation.catch(() => {});
      } catch (_error) { /* Already disconnected. */ }
    }
    if (!updateView) this.data.wifiPassword = '';
    if (updateView) this.setData({ provisioning: false, wifiPassword: '',
      ...(this.data.provisioning ? { bleStatus: '已停止配网，可重新开始' } : {}) });
  },

  connectSetupWifi() {
    if (this.data.provisioning || this.data.connecting || this.data.binding) return;
    const SSID = this.data.setupSsid.trim();
    const password = this.data.setupPassword;
    if (!SSID || !password) {
      wx.showToast({ title: '填写设备热点和配网口令', icon: 'none' });
      return;
    }
    this.setData({ connecting: true, wifiStatus: '正在连接设备热点' });
    wx.startWifi({
      success: () => wx.connectWifi({
        SSID, password,
        success: () => this.setData({ wifiStatus: '已连接设备热点，请在系统浏览器打开配网页', setupPassword: '' }),
        fail: (error) => this.setData({ wifiStatus: `自动连接未完成：${error.errMsg || '请到手机 Wi-Fi 设置手动连接'}`, setupPassword: '' }),
        complete: () => this.setData({ connecting: false })
      }),
      fail: (error) => this.setData({ connecting: false, setupPassword: '', wifiStatus: `无法启动 Wi-Fi：${error.errMsg || '请到手机 Wi-Fi 设置手动连接'}` })
    });
  },

  copySetupUrl() {
    wx.setClipboardData({ data: SETUP_URL, success: () => wx.showToast({ title: '地址已复制', icon: 'success' }) });
  },

  async claim() {
    const deviceId = this.data.deviceId.trim();
    const claimCode = this.data.claimCode.trim();
    const scene = this._claimScene;
    if (!deviceId || (!claimCode && !scene) || this.data.binding || this.data.previewing || this.data.provisioning || this.data.connecting) {
      wx.showToast({ title: '请先扫码或填写认领信息', icon: 'none' });
      return;
    }
    this.setData({ binding: true });
    try {
      if (scene) await api.claimDeviceScene(scene);
      else await api.claimDevice(deviceId, claimCode);
      api.selectDevice(deviceId);
      this._claimScene = '';
      this.setData({ claimCode: '', hasClaimScene: false });
      wx.showToast({ title: '添加成功', icon: 'success' });
      setTimeout(() => wx.switchTab({ url: '/pages/home/index' }), 450);
    } catch (error) {
      wx.showToast({ title: error.message || '添加失败', icon: 'none' });
    } finally { this.setData({ binding: false }); }
  }
});
