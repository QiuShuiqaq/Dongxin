const api = require('../../utils/api');

function shortId(userId) {
  const value = String(userId || '');
  return value.length > 12 ? `${value.slice(0, 6)}…${value.slice(-4)}` : value;
}

Page({
  data: {
    loading: true,
    error: '',
    device: null,
    isOwner: false,
    members: [],
    invitation: null,
    inviteCode: '',
    busy: false
  },

  onLoad(options) {
    if (options.inviteCode) {
      try { this.setData({ inviteCode: decodeURIComponent(options.inviteCode) }); }
      catch (_error) { wx.showToast({ title: '邀请码无效，请手动输入', icon: 'none' }); }
    }
  },
  onShow() { this.loadData(); },

  async loadData() {
    this.setData({ loading: true, error: '' });
    try {
      const overview = await api.getDeviceOverview();
      if (!overview.deviceId) {
        this.setData({ loading: false, device: null, members: [] });
        return;
      }
      const response = await api.getFamilyMembers();
      const members = (response.items || []).map((item) => ({
        ...item,
        name: item.displayName || '家人',
        label: item.role === 'OWNER' ? '设备主人' : '家庭成员',
        shortId: shortId(item.userId)
      }));
      this.setData({
        loading: false,
        device: overview.device,
        isOwner: overview.device?.role === 'OWNER',
        members
      });
    } catch (error) {
      this.setData({ loading: false, error: error.message || '家庭成员读取失败' });
    }
  },

  changeInviteCode(event) { this.setData({ inviteCode: event.detail.value.trim() }); },

  async generateInvitation() {
    if (!this.data.isOwner || this.data.busy) return;
    this.setData({ busy: true });
    try {
      const invitation = await api.createInvitation();
      this.setData({ invitation });
    } catch (error) {
      wx.showToast({ title: error.message || '邀请未生成', icon: 'none' });
    } finally { this.setData({ busy: false }); }
  },

  copyInvitation() {
    if (!this.data.invitation?.code) return;
    wx.setClipboardData({ data: this.data.invitation.code, success: () => wx.showToast({ title: '邀请码已复制', icon: 'success' }) });
  },

  onShareAppMessage() {
    if (!this.data.invitation?.code) return { title: '东信智能浴霸', path: '/pages/home/index' };
    return {
      title: '邀请你加入我的浴霸家庭',
      path: `/pages/family/index?inviteCode=${encodeURIComponent(this.data.invitation.code)}`
    };
  },

  async redeemInvitation() {
    const code = this.data.inviteCode.trim();
    if (!code || this.data.busy) return;
    this.setData({ busy: true });
    try {
      const result = await api.redeemInvitation(code);
      if (result.deviceId) api.selectDevice(result.deviceId);
      this.setData({ inviteCode: '' });
      wx.showToast({ title: '已加入家庭', icon: 'success' });
      setTimeout(() => wx.switchTab({ url: '/pages/home/index' }), 450);
    } catch (error) {
      wx.showToast({ title: error.message || '加入失败', icon: 'none' });
    } finally { this.setData({ busy: false }); }
  },

  removeMember(event) {
    if (!this.data.isOwner || this.data.busy) return;
    const userId = event.currentTarget.dataset.userId;
    wx.showModal({
      title: '移除家庭成员',
      content: '移除后，该成员将不能再查看或控制这台设备。',
      confirmColor: '#b05239',
      success: async (result) => {
        if (!result.confirm) return;
        this.setData({ busy: true });
        try {
          await api.removeFamilyMember(userId);
          await this.loadData();
        } catch (error) {
          wx.showToast({ title: error.message || '移除失败', icon: 'none' });
        } finally { this.setData({ busy: false }); }
      }
    });
  },

  leaveFamily() {
    if (this.data.isOwner || this.data.busy) return;
    wx.showModal({
      title: '退出这个家庭',
      content: '退出后将不能再查看或控制这台设备。',
      confirmColor: '#b05239',
      success: async (result) => {
        if (!result.confirm) return;
        this.setData({ busy: true });
        try {
          await api.leaveFamily();
          api.selectDevice('');
          wx.switchTab({ url: '/pages/home/index' });
        } catch (error) {
          wx.showToast({ title: error.message || '退出失败', icon: 'none' });
        } finally { this.setData({ busy: false }); }
      }
    });
  }
});
