const api = require('../../utils/api');
const { formatMode } = require('../../utils/format');

Page({
  data: {
    loading: true,
    error: '',
    userId: '',
    displayName: '',
    device: null,
    roleText: '',
    isOwner: false,
    settings: null,
    modeText: '',
    saving: false,
    modes: [
      { label: '实用', value: 'PRACTICAL' },
      { label: '轻松', value: 'RELAXED' },
      { label: '安静', value: 'QUIET' }
    ]
  },

  onShow() { this.loadData(); },

  async loadData() {
    this.setData({ loading: true, error: '' });
    try {
      const [me, overview] = await Promise.all([api.getMe(), api.getDeviceOverview()]);
      const user = me.user || me;
      const device = overview.deviceId ? overview.device : null;
      const isOwner = device?.role === 'OWNER';
      let settings = null;
      if (device) {
        const response = await api.getProactiveSettings();
        settings = response.settings || response;
      }
      this.setData({
        loading: false,
        userId: user.userId || user.id || '',
        displayName: user.displayName || '家人',
        device,
        isOwner,
        roleText: isOwner ? '设备主人' : '家庭成员',
        settings,
        modeText: settings ? formatMode(settings.mode) : ''
      });
    } catch (error) {
      this.setData({ loading: false, error: error.message || '设置读取失败' });
    }
  },

  async savePatch(patch) {
    if (!this.data.isOwner || this.data.saving) return;
    this.setData({ saving: true });
    try {
      const response = await api.updateProactiveSettings(patch);
      const settings = response.settings || response;
      this.setData({ settings, modeText: formatMode(settings.mode) });
      wx.showToast({ title: '已保存', icon: 'success' });
    } catch (error) {
      wx.showToast({ title: error.message || '保存失败', icon: 'none' });
      await this.loadData();
    } finally { this.setData({ saving: false }); }
  },

  toggleEnabled(event) { this.savePatch({ enabled: event.detail.value }); },
  changeMode(event) { this.savePatch({ mode: event.detail.value }); },
  toggleQuiet(event) {
    const quietHours = this.data.settings?.quietHours || { start: '22:00', end: '07:00' };
    this.savePatch({ quietHours: { ...quietHours, enabled: event.detail.value } });
  },
  changeQuietStart(event) { this.setData({ 'settings.quietHours.start': event.detail.value }); },
  changeQuietEnd(event) { this.setData({ 'settings.quietHours.end': event.detail.value }); },
  saveQuietHours() { this.savePatch({ quietHours: this.data.settings.quietHours }); },
  editName() {
    wx.showModal({
      title: '修改称呼',
      editable: true,
      content: this.data.displayName,
      placeholderText: '家庭成员看到的称呼',
      success: async (result) => {
        if (!result.confirm) return;
        const displayName = String(result.content || '').trim();
        if (!displayName || displayName.length > 24) {
          wx.showToast({ title: '称呼需为 1–24 个字', icon: 'none' });
          return;
        }
        try {
          const response = await api.updateProfile(displayName);
          this.setData({ displayName: response.user?.displayName || displayName });
        } catch (error) {
          wx.showToast({ title: error.message || '称呼未保存', icon: 'none' });
        }
      }
    });
  },
  goFamily() { wx.navigateTo({ url: '/pages/family/index' }); },
  goOnboarding() { wx.navigateTo({ url: '/pages/onboarding/index' }); }
});
