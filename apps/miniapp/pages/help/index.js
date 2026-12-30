const api = require('../../utils/api');

Page({
  data: {
    hasDevice: false,
    error: '',
    question: '',
    searching: false,
    result: null,
    quickQuestions: [
      '浴霸显示故障码怎么办？',
      '浴霸的面板怎么清洁？',
      '在线语音连不上该怎么检查？'
    ]
  },

  onShow() { this.loadDevice(); },

  async loadDevice() {
    try {
      const data = await api.getDeviceOverview();
      this.setData({ hasDevice: Boolean(data.deviceId), error: '' });
    } catch (error) {
      this.setData({ hasDevice: false, error: error.message || '无法连接服务' });
    }
  },

  handleInput(event) { this.setData({ question: event.detail.value }); },
  useQuestion(event) { this.setData({ question: event.currentTarget.dataset.question }, () => this.search()); },

  async search() {
    const question = String(this.data.question || '').trim();
    if (!question || this.data.searching || !this.data.hasDevice) return;
    this.setData({ searching: true, result: null });
    try {
      const result = await api.queryKnowledge(question);
      this.setData({ result });
    } catch (error) {
      wx.showToast({ title: error.message || '暂时无法查询', icon: 'none' });
    } finally { this.setData({ searching: false }); }
  },

  goOnboarding() { wx.navigateTo({ url: '/pages/onboarding/index' }); }
});
