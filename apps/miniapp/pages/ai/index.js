const api = require('../../utils/api');

const SUGGESTIONS = ['今天聊聊太空', '给我讲个笑话', '浴霸怎么清洁'];

Page({
  data: {
    deviceId: '',
    deviceName: '',
    hasDevice: false,
    error: '',
    inputText: '',
    sending: false,
    messages: [],
    suggestions: SUGGESTIONS,
    scrollTo: ''
  },

  onShow() { this.loadDevice(); },

  async loadDevice() {
    try {
      const overview = await api.getDeviceOverview();
      if (!overview.deviceId) {
        this.setData({ hasDevice: false, error: '' });
        return;
      }
      if (this.data.deviceId !== overview.deviceId) this.setData({ messages: [] });
      this.setData({
        hasDevice: true,
        deviceId: overview.deviceId,
        deviceName: overview.device?.name || overview.deviceId,
        error: ''
      });
    } catch (error) {
      this.setData({ hasDevice: false, error: error.message || '无法连接服务' });
    }
  },

  handleInput(event) { this.setData({ inputText: event.detail.value }); },

  useSuggestion(event) {
    this.setData({ inputText: event.currentTarget.dataset.text }, () => this.send());
  },

  async send() {
    const text = String(this.data.inputText || '').trim();
    if (!text || this.data.sending || !this.data.hasDevice) return;
    const id = `u-${Date.now()}`;
    this.setData({
      inputText: '',
      sending: true,
      messages: [...this.data.messages, { id, role: 'user', text }],
      scrollTo: id
    });
    try {
      const result = await api.runVoiceTurn(text);
      this.addReply(result.replyText || result.reply || '暂时没有收到回复');
    } catch (error) {
      this.addReply(`暂时没能回答：${error.message || '网络异常'}`);
    } finally { this.setData({ sending: false }); }
  },

  addReply(text) {
    const id = `a-${Date.now()}`;
    this.setData({ messages: [...this.data.messages, { id, role: 'assistant', text }], scrollTo: id });
  },

  goOnboarding() { wx.navigateTo({ url: '/pages/onboarding/index' }); }
});
