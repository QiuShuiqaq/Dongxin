const api = require('../../utils/api');
const { issueAndAwait, showCommandResult } = require('../../utils/commands');
const { formatIntent } = require('../../utils/format');

const GROUPS = [
  {
    title: '照明与空气',
    options: [
      { label: '照明', on: 'LIGHT_ON', off: 'LIGHT_OFF' },
      { label: '吹风', on: 'FAN_ON', off: 'FAN_OFF' },
      { label: '换气', on: 'VENTILATION_ON', off: 'VENTILATION_OFF' },
      { label: '摆风', on: 'SWING_ON', off: 'SWING_OFF' }
    ]
  },
  {
    title: '取暖与干燥',
    options: [
      { label: '弱暖', on: 'HEAT_WEAK_ON', off: 'HEAT_WEAK_OFF' },
      { label: '强暖', on: 'HEAT_STRONG_ON', off: 'HEAT_STRONG_OFF' },
      { label: '干燥', on: 'DRY_ON', off: 'DRY_OFF' }
    ]
  }
];

function availableGroups(capabilities, activeModes) {
  const active = new Set(activeModes || []);
  return GROUPS.map((group) => ({
    title: group.title,
    options: group.options.map((item) => {
      const selected = active.has(item.on);
      return {
        label: item.label,
        selected,
        intent: selected ? item.off : item.on,
        action: selected ? '关闭' : '开启'
      };
    }).filter((item) => capabilities[item.intent] === true)
  })).filter((group) => group.options.length > 0);
}

Page({
  data: {
    loading: true,
    busy: false,
    error: '',
    state: null,
    deviceName: '',
    online: false,
    canControl: false,
    groups: [],
    modes: [],
    canStandby: false,
    canSetTimer: false,
    timerMinutes: 30
  },

  onShow() { this.loadData(); },
  onPullDownRefresh() { this.loadData().finally(() => wx.stopPullDownRefresh()); },

  async loadData() {
    this.setData({ loading: true, error: '' });
    try {
      const data = await api.getDeviceOverview();
      if (!data.deviceId) throw new Error('请先添加设备');
      const state = data.state || {};
      const connection = data.connection || {};
      const capabilities = connection.commandCapabilities || data.commandCapabilities || {};
      this.setData({
        loading: false,
        state,
        deviceName: data.device?.name || data.deviceId,
        online: connection.status === 'ONLINE',
        canControl: connection.status === 'ONLINE' && connection.canSendCommand === true,
        groups: availableGroups(capabilities, state.activeModes),
        modes: (state.activeModes || []).map(formatIntent),
        canStandby: capabilities.STANDBY === true,
        canSetTimer: capabilities.SET_TIMER === true
      });
    } catch (error) {
      this.setData({ loading: false, state: null, error: error.message || '设备状态读取失败' });
    }
  },

  async handleControl(event) {
    if (this.data.busy || !this.data.canControl) return;
    const intent = event.currentTarget.dataset.intent;
    if (!intent) return;
    this.setData({ busy: true });
    try {
      const outcome = await issueAndAwait(intent);
      showCommandResult(outcome.status);
      await this.loadData();
    } catch (error) {
      wx.showToast({ title: error.message || '操作未完成', icon: 'none' });
    } finally { this.setData({ busy: false }); }
  },

  decreaseTimer() { this.setData({ timerMinutes: Math.max(1, this.data.timerMinutes - 5) }); },
  increaseTimer() { this.setData({ timerMinutes: Math.min(120, this.data.timerMinutes + 5) }); },

  async applyTimer() {
    if (this.data.busy || !this.data.canControl || !this.data.canSetTimer) return;
    this.setData({ busy: true });
    try {
      const outcome = await issueAndAwait('SET_TIMER', { durationMinutes: this.data.timerMinutes });
      showCommandResult(outcome.status);
      await this.loadData();
    } catch (error) {
      wx.showToast({ title: error.message || '定时未设置', icon: 'none' });
    } finally { this.setData({ busy: false }); }
  }
});
