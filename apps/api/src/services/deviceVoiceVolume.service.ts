import * as deviceVolume from '../repositories/deviceVolume.repository.js';

type VolumeRequest = { kind: 'SET'; value: number } | { kind: 'UP' | 'DOWN' | 'MAX' | 'MIN' };

const MIN_VOLUME = 5;
const MAX_VOLUME = 80;
const VOLUME_STEP = 10;

export async function handleDeviceVoiceVolumeCommand(deviceId: string, text: string): Promise<string | null> {
  const request = parseDeviceVoiceVolumeCommand(text);
  if (!request) return null;

  const current = await deviceVolume.getDeviceVolume(deviceId);
  const requested = request.kind === 'SET' ? request.value
    : request.kind === 'UP' ? current + VOLUME_STEP
    : request.kind === 'DOWN' ? current - VOLUME_STEP
    : request.kind === 'MAX' ? MAX_VOLUME : MIN_VOLUME;

  if (request.kind === 'SET' && (requested < MIN_VOLUME || requested > MAX_VOLUME)) {
    return `我的播报音量可以设在 ${MIN_VOLUME}% 到 ${MAX_VOLUME}% 之间，这次没有改动。`;
  }
  const next = Math.max(MIN_VOLUME, Math.min(MAX_VOLUME, requested));
  if (next === current) {
    if (request.kind === 'SET') return `我的播报音量已经是 ${current}% 了。`;
    return `我的播报音量已经是${request.kind === 'DOWN' || request.kind === 'MIN' ? '最低' : '最高'}的 ${current}% 了。`;
  }
  await deviceVolume.saveDeviceVolume(deviceId, next);
  return `好的，接下来我会用 ${next}% 的音量回答。`;
}

export function parseDeviceVoiceVolumeCommand(text: string): VolumeRequest | null {
  const normalized = text.normalize('NFKC').replace(/[\s，。！!？?、,.;；:：]/g, '');
  if (!/(?:音量|声音)/.test(normalized)) return null;
  if (/(?:风机|风扇|吹风|换气|取暖|暖风|温度|恒温|照明|灯光|噪声|噪音|音乐|手机|麦克风|收音|采音|识别)/.test(normalized)) return null;
  if (/(?:不要|先别|别|不用|无需|不需要|不想|禁止|为什么|怎么|什么意思|会怎样|会怎么样|能不能|可不可以|是否|假设|假如|如果|比如|例如)/.test(normalized)) return null;

  const exact = normalized.match(/(?:调(?:整)?|设(?:置)?|改|开)(?:到|成|为|至)(?:百分之)?([0-9]{1,3}|[零一二两三四五六七八九十百]{1,6})(?:%|百分比)?/);
  if (exact) {
    const value = /^\d+$/.test(exact[1]) ? Number(exact[1]) : chineseNumber(exact[1]);
    return value === null ? null : { kind: 'SET', value };
  }
  if (/(?:调到|调成|开到|设为|设置为)最大|最大音量|音量最大/.test(normalized)) return { kind: 'MAX' };
  if (/(?:调到|调成|开到|设为|设置为)最小|最小音量|音量最小/.test(normalized)) return { kind: 'MIN' };

  const up = /调大|调高|加大|提高|增大|放大|开大|大一点|大点|大一些|响一点|太小|有点小/.test(normalized);
  const down = /调小|调低|减小|降低|开小|小一点|小点|小一些|轻一点|太大|有点大/.test(normalized);
  if (up === down) return null;
  return { kind: up ? 'UP' : 'DOWN' };
}

function chineseNumber(text: string): number | null {
  const digits: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  let value = 0;
  let digit = 0;
  for (const char of text) {
    if (char === '百' || char === '十') {
      value += (digit || 1) * (char === '百' ? 100 : 10);
      digit = 0;
    } else if (char in digits) {
      digit = digits[char];
    } else {
      return null;
    }
  }
  return value + digit;
}
