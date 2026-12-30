function valid(value, minLength, maxLength) {
  return typeof value === 'string' && value.length >= minLength && value.length <= maxLength && /^[A-Za-z0-9_-]+$/.test(value);
}

function parseDeviceQr(rawValue) {
  const raw = String(rawValue || '').trim();
  let deviceId = '';
  let claimCode = '';
  let setupSsid = '';
  let setupPassword = '';
  let includesSetup = false;
  if (raw.startsWith('DXBATH:1:')) {
    const parts = raw.split(':');
    if (parts.length === 4) {
      deviceId = parts[2];
      claimCode = parts[3];
    }
  } else if (raw.startsWith('{')) {
    try {
      const value = JSON.parse(raw);
      if (value.v === 1 || value.v === 2) {
        deviceId = value.deviceId;
        claimCode = value.claimCode;
        if (value.v === 2) {
          includesSetup = true;
          setupSsid = value.setupSsid;
          setupPassword = value.setupPassword;
        }
      }
    } catch (_error) { /* invalid QR */ }
  } else {
    try {
      const value = new URL(raw);
      if (value.protocol === 'https:') {
        deviceId = value.searchParams.get('deviceId') || '';
        claimCode = value.searchParams.get('claimCode') || '';
      }
    } catch (_error) { /* invalid QR */ }
  }
  if (!valid(deviceId, 1, 128) || !valid(claimCode, 20, 64)) {
    throw new Error('二维码不是东信设备认领码');
  }
  if (includesSetup) {
    if (typeof setupSsid !== 'string' || !/^DX-SETUP-[A-Fa-f0-9]{6}$/.test(setupSsid) ||
        typeof setupPassword !== 'string' || setupPassword.length < 12 || setupPassword.length > 63) {
      throw new Error('二维码中的设备配网信息无效');
    }
    return { deviceId, claimCode, setupSsid, setupPassword };
  }
  return { deviceId, claimCode };
}

module.exports = { parseDeviceQr };
