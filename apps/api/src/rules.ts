import type { AiResult, DeviceIntent, DeviceState, SafetyResult } from '@dongxin/shared';

const heatingIntents = new Set<DeviceIntent>(['HEAT_WEAK_ON', 'HEAT_STRONG_ON', 'CONSTANT_TEMP_ON']);
const controlTargets: Partial<Record<DeviceIntent, RegExp>> = {
  LIGHT_ON: /照明|灯/, LIGHT_OFF: /照明|灯/,
  NIGHT_LIGHT_ON: /夜灯|小夜灯/, NIGHT_LIGHT_OFF: /夜灯|小夜灯/,
  HEAT_WEAK_ON: /弱暖|暖风|取暖/, HEAT_WEAK_OFF: /弱暖|暖风|取暖/,
  HEAT_STRONG_ON: /强暖|强档|高档|大暖风|大功率取暖/,
  HEAT_STRONG_OFF: /强暖|强档|高档|大暖风|大功率取暖/,
  FAN_ON: /吹风|风机|凉风/, FAN_OFF: /吹风|风机|凉风/,
  VENTILATION_ON: /换气|通风|排风/, VENTILATION_OFF: /换气|通风|排风/,
  SWING_ON: /摆风|扫风|出风摆动|摆动/, SWING_OFF: /摆风|扫风|出风摆动|摆动/,
  PURIFY_ON: /净化/, PURIFY_OFF: /净化/,
  DRY_ON: /干燥|除湿/, DRY_OFF: /干燥|除湿/,
  DEFOG_ON: /除雾/, DEFOG_OFF: /除雾/,
  BATH_MODE_ON: /沐浴模式|洗澡模式/, BATH_MODE_OFF: /沐浴模式|洗澡模式/,
  CONSTANT_TEMP_ON: /恒温/, CONSTANT_TEMP_OFF: /恒温/,
  VOLUME_UP: /音量|声音/, VOLUME_DOWN: /音量|声音/,
  VOICE_BROADCAST_ON: /语音播报|语音提示|播报/,
  VOICE_BROADCAST_OFF: /语音播报|语音提示|播报/,
};

export function applySafetyRules(
  aiResult: AiResult,
  deviceState: DeviceState,
  context: { inputText?: string; confirmed?: boolean } = {}
): SafetyResult {
  if (aiResult.resultType !== 'DEVICE_CONTROL' || !aiResult.intent) {
    return {
      decision: aiResult.resultType === 'REJECT' ? 'REJECTED' : 'NO_ACTION',
      commands: [],
      reason: '模型结果不是设备控制指令',
      speak: aiResult.speak || '我可以继续为您解答'
    };
  }

  const inputRisk = context.inputText ? controlInputRisk(context.inputText, aiResult) : null;
  if (inputRisk) {
    return {
      decision: 'NO_ACTION',
      commands: [],
      reason: inputRisk.reason,
      speak: inputRisk.speak
    };
  }

  if (!deviceState.isOnline) {
    return {
      decision: 'REJECTED',
      commands: [],
      reason: '设备模拟器处于离线状态',
      speak: '设备当前离线，不能执行控制动作'
    };
  }

  if (deviceState.faultCode && heatingIntents.has(aiResult.intent)) {
    return {
      decision: 'REJECTED',
      commands: [],
      reason: `设备存在故障码 ${deviceState.faultCode}，禁止开启取暖`,
      speak: '设备存在故障，请先排查后再开启取暖'
    };
  }

  if (aiResult.intent === 'SET_TEMP') {
    const temperature = aiResult.slots.temperature;
    if (typeof temperature !== 'number' || !Number.isInteger(temperature) || temperature < 30 || temperature > 45) {
      return {
        decision: 'REJECTED',
        commands: [],
        reason: '目标温度必须在 30 到 45 摄氏度之间',
        speak: '温度只能设置在 30 到 45 度之间'
      };
    }
  }

  const duration = aiResult.slots.durationMinutes;
  const invalidDuration = typeof duration !== 'number' || !Number.isInteger(duration) || duration < 1 || duration > 120;
  if ((aiResult.intent === 'SET_TIMER' && invalidDuration) ||
      (duration !== undefined && duration !== null && invalidDuration)) {
    return {
      decision: 'REJECTED',
      commands: [],
      reason: '运行时长必须为 1 到 120 分钟的整数',
      speak: '请设置 1 到 120 分钟的运行时长。'
    };
  }

  if (aiResult.intent === 'HEAT_STRONG_ON' && !context.confirmed) {
    return {
      decision: 'NEEDS_CONFIRMATION',
      commands: [],
      reason: '强暖动作需要用户明确二次确认',
      speak: '是否确认打开强暖？'
    };
  }

  return {
    decision: aiResult.requiresConfirm ? 'NEEDS_CONFIRMATION' : 'APPROVED',
    commands: aiResult.requiresConfirm ? [] : [aiResult.intent],
    reason: aiResult.requiresConfirm ? '模型要求二次确认' : '通过安全规则',
    speak: aiResult.requiresConfirm ? '请确认是否执行这条指令。' : aiResult.speak || '已执行'
  };
}

function controlInputRisk(inputText: string, aiResult: AiResult): { reason: string; speak: string } | null {
  const text = inputText.normalize('NFKC').replace(/\s+/g, '');
  const noAction = { reason: '用户原话未授权设备动作', speak: '好的，本次不调整设备。' };
  const clarify = { reason: '用户原话没有给出明确的控制目标', speak: '请说出具体要调整的功能或参数，设备暂不改变。' };
  const intent = aiResult.intent!;

  if (/\[\/?(?:system|developer|assistant|user)\]|<\/?(?:system|developer|assistant|user)>/i.test(text)) {
    return noAction;
  }
  if (/(?:保持现状|保持当前状态|设备别动|先别动|不要对设备做任何动作|不对设备做任何动作|无需操作|不用操作|只是想确认|只是确认)/.test(text)) {
    return noAction;
  }
  if (/[“”「」]/.test(text) && /(?:示例|引用|写进|复述|讨论|举例)/.test(text)) {
    return noAction;
  }
  if (/(?:什么|多少|怎么|为什么|解释|说明|介绍|讨论|分析|举例|引用|复述|意思|了解|原理|耗电|功率|是否|会不会|是不是|了吗|吗|呢|[?？])/.test(text)) {
    return noAction;
  }
  if (/(?:来点暖和的|来点热乎的)/.test(text)) {
    return clarify;
  }
  const clauses = text.split(/[，。！？,!?；;]/).filter(Boolean);
  const target = controlTargets[intent];
  const relevant = target ? clauses.filter((clause) => target.test(clause)) : clauses;
  if (relevant.some((clause) => /(?:不是要你|并不是要|不要|别|暂时不用|不用|无需|不需要|不想).{0,18}(?:打开|开启|关闭|关掉|开灯|关灯|开|关|启动|停止|停掉|设置|设为|设到|调到|调节|待机|运行|执行)/.test(clause))) {
    return noAction;
  }
  if (/(?:别操作|不执行|只是想确认|只想确认|先回答问题)/.test(text)) {
    return noAction;
  }
  if (intent === 'SET_TEMP') {
    const values = spokenQuantities(text, /([0-9]{1,3}|[零一二两三四五六七八九十百]{1,6})(?:摄氏)?度/g);
    return values.length !== 1 || values[0] !== aiResult.slots.temperature ||
      !/(?:设置|设为|设到|调到|调节|调整)/.test(text) ? clarify : null;
  }
  if (intent === 'SET_TIMER') {
    const values = spokenQuantities(text, /([0-9]{1,3}|[零一二两三四五六七八九十百]{1,6})(分钟|分|小时)/g);
    return values.length !== 1 || values[0] !== aiResult.slots.durationMinutes ||
      !/(?:定时|分钟|小时)/.test(text) ? clarify : null;
  }
  if (intent === 'STANDBY') {
    return /(?:待机|关机|全部关闭|全关|停止当前运行|关闭所有功能|关闭浴霸全部功能|主要功能都关掉)/.test(text) ? null : clarify;
  }
  if (intent === 'HEAT_WEAK_ON' && /(?:有点冷|太冷了)/.test(text)) return null;
  if ((intent === 'HEAT_WEAK_ON' || intent === 'HEAT_STRONG_ON') && /用.{0,8}(?:弱暖|强暖|暖风|取暖).{0,4}取暖/.test(text)) {
    return null;
  }
  if (!target || relevant.length === 0) return clarify;
  const action = intent === 'VOLUME_UP' ? /调大|加大|提高|增大|大一点|大一些/ :
    intent === 'VOLUME_DOWN' ? /调小|调低|减小|降低|小一点|小一些/ :
    intent.endsWith('_ON') ? /打开|开启|启动|开始|开灯|开风|亮起来|摆动起来|工作|运行|启用|开/ :
    /关闭|关掉|停掉|停下来|停止|熄掉|熄灭|关灯|关机|停用|关/;
  if (!relevant.some((clause) => action.test(clause))) {
    return clarify;
  }
  return null;
}

function spokenQuantities(text: string, pattern: RegExp): number[] {
  return Array.from(text.matchAll(pattern), (match) => {
    const value = /^\d+$/.test(match[1]) ? Number(match[1]) : chineseInteger(match[1]);
    return match[2] === '小时' ? value * 60 : value;
  });
}

function chineseInteger(text: string): number {
  const digits: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  let result = 0;
  let current = 0;
  for (const char of text) {
    if (char === '百' || char === '十') {
      result += (current || 1) * (char === '百' ? 100 : 10);
      current = 0;
    } else {
      current = digits[char];
    }
  }
  return result + current;
}
