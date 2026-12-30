const api = require('./api');

const HEATING_INTENTS = new Set(['HEAT_WEAK_ON', 'HEAT_STRONG_ON', 'DRY_ON']);
const TERMINAL_FAILURES = new Set(['FAILED', 'REJECTED', 'TIMEOUT', 'EXPIRED', 'CANCELLED']);

function confirmHeating(intent) {
  if (!HEATING_INTENTS.has(intent)) return Promise.resolve(true);
  return new Promise((resolve) => {
    wx.showModal({
      title: '确认开启发热功能',
      content: '请确认浴霸周围无人遮挡，且现场可以观察设备状态。',
      confirmText: '确认开启',
      success(result) { resolve(result.confirm === true); },
      fail() { resolve(false); }
    });
  });
}

function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function issueAndAwait(intent, slots = {}) {
  if (!await confirmHeating(intent)) return { status: 'CANCELLED' };
  const result = await api.sendDeviceCommand(intent, slots);
  let status = result.status || result.command?.status || 'QUEUED';
  const commandId = result.commandId || result.command?.id;
  if (status === 'APPLIED' || TERMINAL_FAILURES.has(status)) return { status, result };
  if (!commandId) throw new Error('服务端未返回命令编号，无法确认执行结果');
  for (let attempt = 0; attempt < 15; attempt += 1) {
    await wait(1000);
    try {
      const update = await api.getDeviceCommand(commandId);
      status = update.status || update.command?.status || status;
      if (status === 'APPLIED' || TERMINAL_FAILURES.has(status)) return { status, result: update };
    } catch (_error) {
      // A failed status read does not prove that the device rejected the command.
    }
  }
  return { status: 'PENDING', result };
}

function showCommandResult(status) {
  const title = status === 'APPLIED' ? '设备已执行'
    : status === 'CANCELLED' ? '已取消'
      : status === 'PENDING' ? '尚未收到设备回执'
        : '设备未执行，请查看状态';
  wx.showToast({ title, icon: status === 'APPLIED' ? 'success' : 'none' });
}

module.exports = { issueAndAwait, showCommandResult };
