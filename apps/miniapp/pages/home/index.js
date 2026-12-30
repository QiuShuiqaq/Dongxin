const api = require('../../utils/api');
const { issueAndAwait, showCommandResult } = require('../../utils/commands');
const { formatIntent } = require('../../utils/format');

function valueOrDash(value, suffix = '') {
  return typeof value === 'number' && Number.isFinite(value) ? `${value}${suffix}` : '--';
}

function quickActions(capabilities, modes) {
  const active = new Set(modes || []);
  const pairs = [
    { label: '照明', on: 'LIGHT_ON', off: 'LIGHT_OFF', active: active.has('LIGHT_ON') },
    { label: '吹风', on: 'FAN_ON', off: 'FAN_OFF', active: active.has('FAN_ON') },
    { label: '换气', on: 'VENTILATION_ON', off: 'VENTILATION_OFF', active: active.has('VENTILATION_ON') }
  ];
  return pairs.map((item) => ({
    label: item.label,
    intent: item.active ? item.off : item.on,
    actionText: item.active ? '关闭' : '开启',
    active: item.active
  })).filter((item) => capabilities[item.intent] === true);
}

Page({
  data: {
    loading: true,
    error: '',
    device: null,
    deviceId: '',
    devices: [],
    deviceNames: [],
    deviceIndex: 0,
    state: null,
    online: false,
    canControl: false,
    statusText: '待确认',
    roleText: '',
    metrics: [],
    modes: [],
    quickActions: [],
    busy: false
  },

  onShow() { this.loadData(); },
  onPullDownRefresh() { this.loadData().finally(() => wx.stopPullDownRefresh()); },

  async loadData() {
    this.setData({ loading: true, error: '' });
    try {
      const result = await api.getDeviceOverview();
      if (!result.deviceId) {
        this.setData({ loading: false, device: null, state: null, devices: [] });
        return;
      }
      const state = result.state || {};
      const connection = result.connection || {};
      const capabilities = connection.commandCapabilities || result.commandCapabilities || {};
      const online = connection.status === 'ONLINE';
      const canControl = online && connection.canSendCommand === true;
      const devices = result.devices || [];
      const deviceIndex = Math.max(0, devices.findIndex((item) => (item.deviceId || item.id) === result.deviceId));
      this.setData({
        loading: false,
        device: result.device || devices[deviceIndex],
        deviceId: result.deviceId,
        devices,
        deviceNames: devices.map((item) => item.name || item.deviceId || item.id),
        deviceIndex,
        state,
        online,
        canControl,
        statusText: connection.status === 'ONLINE' ? '在线' : connection.status === 'FAULT' ? '设备故障' : connection.status === 'PENDING' ? '待确认' : '离线',
        roleText: result.device?.role === 'OWNER' ? '主人' : '家庭成员',
        metrics: [
          { label: '室温', value: valueOrDash(state.ambientTemperature, '°C') },
          { label: '湿度', value: valueOrDash(state.humidity, '%') },
          { label: '目标温度', value: valueOrDash(state.targetTemperature, '°C') },
          { label: '人感', value: state.hasOccupancy === true ? '有人' : state.hasOccupancy === false ? '无人' : '--' }
        ],
        modes: (state.activeModes || []).map(formatIntent),
        quickActions: quickActions(capabilities, state.activeModes)
      });
    } catch (error) {
      this.setData({ loading: false, device: null, state: null, error: error.message || '设备加载失败' });
    }
  },

  changeDevice(event) {
    const device = this.data.devices[Number(event.detail.value)];
    if (!device) return;
    api.selectDevice(device.deviceId || device.id);
    this.loadData();
  },

  async handleQuick(event) {
    if (this.data.busy || !this.data.canControl) return;
    const intent = event.currentTarget.dataset.intent;
    this.setData({ busy: true });
    try {
      const outcome = await issueAndAwait(intent);
      showCommandResult(outcome.status);
      await this.loadData();
    } catch (error) {
      wx.showToast({ title: error.message || '操作未完成', icon: 'none' });
    } finally { this.setData({ busy: false }); }
  },

  goControl() { wx.navigateTo({ url: '/pages/control/index' }); },
  goOnboarding() { wx.navigateTo({ url: '/pages/onboarding/index' }); },
  goAi() { wx.switchTab({ url: '/pages/ai/index' }); },
  goFamily() { wx.navigateTo({ url: '/pages/family/index' }); }
});
