import { randomUUID } from 'node:crypto';
import type { DeviceIntent } from '@dongxin/shared';
import { ApiError } from '../http/apiError.js';
import { CLOUD_SIMULATOR_ID } from '../runtime/operationsDeviceVisibility.js';
import { isCommandCurrent } from '../runtime/commandGuard.js';
import { devicePresence } from '../runtime/devicePresence.js';
import { listDeviceCommands, listDeviceEvents } from '../repositories/system.repository.js';
import { getMqttGatewayStatus, publishDeviceDisconnectRequest, publishQueuedDeviceCommand } from './mqttGateway.service.js';
import { getDevice, getDeviceState, queueDeviceCommand } from './deviceRegistry.service.js';
import { appendLog } from './log.service.js';

export const OPERATIONS_COMMAND_INTENTS = [
  'LIGHT_ON', 'LIGHT_OFF',
  'VENTILATION_ON', 'VENTILATION_OFF',
  'FAN_ON', 'FAN_OFF',
  'SWING_ON', 'SWING_OFF',
  'HEAT_WEAK_ON', 'HEAT_STRONG_ON', 'HEAT_WEAK_OFF', 'HEAT_STRONG_OFF',
  'DRY_ON', 'DRY_OFF',
  'STANDBY', 'SET_TIMER',
] as const satisfies readonly DeviceIntent[];

const commandLocks = new Map<string, Promise<void>>();

async function withDeviceCommandLock<T>(deviceId: string, action: () => Promise<T>): Promise<T> {
  const previous = commandLocks.get(deviceId) ?? Promise.resolve();
  let release!: () => void;
  const completion = new Promise<void>((resolve) => { release = resolve; });
  commandLocks.set(deviceId, completion);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (commandLocks.get(deviceId) === completion) commandLocks.delete(deviceId);
  }
}

function commandCapabilities(capabilities: Record<string, boolean> | undefined) {
  const mqttCommand = capabilities?.mqttCommand === true;
  const heatingVerified = process.env.OPERATIONS_HEATING_CONTROL_VERIFIED === 'true';
  const timerVerified = process.env.OPERATIONS_TIMER_CONTROL_VERIFIED === 'true';
  return {
    LIGHT_ON: mqttCommand && capabilities?.stm32LightControl === true,
    LIGHT_OFF: mqttCommand && capabilities?.stm32LightControl === true,
    VENTILATION_ON: mqttCommand && capabilities?.stm32VentilationControl === true,
    VENTILATION_OFF: mqttCommand && capabilities?.stm32VentilationControl === true,
    FAN_ON: mqttCommand && capabilities?.stm32FanControl === true,
    FAN_OFF: mqttCommand && capabilities?.stm32FanControl === true,
    SWING_ON: mqttCommand && capabilities?.stm32SwingControl === true,
    SWING_OFF: mqttCommand && capabilities?.stm32SwingControl === true,
    HEAT_WEAK_ON: mqttCommand && heatingVerified && capabilities?.stm32HeaterOnControl === true,
    HEAT_STRONG_ON: mqttCommand && heatingVerified && capabilities?.stm32HeaterOnControl === true,
    HEAT_WEAK_OFF: mqttCommand && capabilities?.stm32HeaterOffControl === true,
    HEAT_STRONG_OFF: mqttCommand && capabilities?.stm32HeaterOffControl === true,
    DRY_ON: mqttCommand && heatingVerified && capabilities?.stm32DryOnControl === true,
    DRY_OFF: mqttCommand && capabilities?.stm32DryOffControl === true,
    STANDBY: mqttCommand && capabilities?.stm32StandbyControl === true,
    SET_TIMER: mqttCommand && timerVerified && capabilities?.stm32TimerControl === true,
  };
}

async function assertReportedStateAllowsCommand(deviceId: string, intent: typeof OPERATIONS_COMMAND_INTENTS[number]) {
  if (intent !== 'FAN_OFF' && intent !== 'VENTILATION_ON' && intent !== 'SWING_ON') return;
  const state = await getDeviceState(deviceId);
  const activeModes = new Set(state.activeModes ?? []);
  const heating = activeModes.has('HEAT_WEAK_ON') || activeModes.has('HEAT_STRONG_ON') ||
    activeModes.has('BATH_MODE_ON') || activeModes.has('CONSTANT_TEMP_ON') || activeModes.has('DRY_ON');
  if (heating && (intent === 'FAN_OFF' || intent === 'VENTILATION_ON')) {
    throw new ApiError(409, 'DEVICE_COMMAND_UNSAFE_STATE', 'Active heating or drying blocks this air-path command');
  }
  if (intent === 'SWING_ON' && !heating && !activeModes.has('FAN_ON') && !activeModes.has('VENTILATION_ON')) {
    throw new ApiError(409, 'DEVICE_COMMAND_UNSAFE_STATE', 'Airflow must be active before swing can start');
  }
}

export async function getOperationsDeviceStatus(deviceId: string) {
  const [device, state] = await Promise.all([getDevice(deviceId), getDeviceState(deviceId)]);
  const mqtt = getMqttGatewayStatus();
  const simulator = device.id === CLOUD_SIMULATOR_ID;
  const capabilities = commandCapabilities(simulator ? undefined : device.capabilities);
  const mqttStatus = devicePresence.mqttStatus(deviceId);
  const mqttOnline = !simulator && mqtt.connected && mqttStatus === 'ONLINE';
  const protocol = mqttOnline ? 'MQTT' : device.protocol;
  const status = mqttOnline ? (device.status === 'FAULT' ? 'FAULT' : 'ONLINE')
    : !simulator && device.protocol === 'MQTT' ? mqttStatus : device.status;
  const canSendCommand = mqttOnline && status === 'ONLINE' && Object.values(capabilities).some(Boolean);
  return { device, state, connection: { status, protocol, canSendCommand, commandCapabilities: capabilities } };
}

export async function getOperationsDeviceDiagnostics(deviceId: string) {
  const [status, events, commands] = await Promise.all([
    getOperationsDeviceStatus(deviceId), listDeviceEvents(), listDeviceCommands(),
  ]);
  return {
    ...status,
    recentEvents: events.filter((event) => event.deviceId === deviceId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 20),
    recentCommands: commands.filter((command) => command.deviceId === deviceId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 20),
  };
}

export async function issueOperationsDeviceCommand(input: {
  deviceId: string;
  confirmDeviceId?: string;
  intent: typeof OPERATIONS_COMMAND_INTENTS[number];
  reason?: string;
  slots?: { durationMinutes?: number };
  operator: string;
  operatorConfirmedOnsite?: boolean;
  source?: 'operations' | 'consumer';
  consumerUserId?: string;
}) {
  if (input.confirmDeviceId !== undefined && input.confirmDeviceId !== input.deviceId) {
    throw new ApiError(422, 'DEVICE_CONFIRMATION_MISMATCH', '确认的设备 ID 与目标设备不一致');
  }
  if (input.operatorConfirmedOnsite === false) {
    throw new ApiError(422, 'ONSITE_CONFIRMATION_REQUIRED', '请确认现场有人并已确认设备安全');
  }
  const command = await withDeviceCommandLock(input.deviceId, async () => {
    const device = await getDevice(input.deviceId);
    if (device.id === CLOUD_SIMULATOR_ID) {
      throw new ApiError(409, 'DEVICE_COMMAND_UNSUPPORTED', '模拟设备不支持远程控制');
    }
    if (!getMqttGatewayStatus().connected || devicePresence.mqttStatus(input.deviceId) !== 'ONLINE') {
      throw new ApiError(409, 'DEVICE_NOT_CONNECTED', '设备当前未在线，未下发指令');
    }
    if (device.status === 'FAULT') {
      throw new ApiError(409, 'DEVICE_COMMAND_UNSUPPORTED', '设备处于故障状态，未下发控制指令');
    }
    if (!commandCapabilities(device.capabilities)[input.intent]) {
      throw new ApiError(409, 'DEVICE_COMMAND_UNSUPPORTED', '设备当前固件未声明支持该远程指令');
    }
    if ((input.intent === 'HEAT_WEAK_ON' || input.intent === 'HEAT_STRONG_ON' || input.intent === 'DRY_ON') &&
      input.operatorConfirmedOnsite !== true) {
      throw new ApiError(422, 'ONSITE_CONFIRMATION_REQUIRED', 'Onsite confirmation is required before starting heating or drying');
    }
    if (input.intent === 'SET_TIMER') {
      const duration = input.slots?.durationMinutes;
      if (typeof duration !== 'number' || !Number.isInteger(duration) || duration < 1 || duration > 120) {
        throw new ApiError(422, 'INVALID_TIMER_DURATION', 'Timer duration must be 1 to 120 minutes');
      }
    }
    await assertReportedStateAllowsCommand(input.deviceId, input.intent);
    const commands = await listDeviceCommands();
    if (commands.some((item) => item.deviceId === input.deviceId && item.status === 'QUEUED' &&
      ['operations', 'consumer'].includes(String(item.slots.delivery)) && isCommandCurrent(item))) {
      throw new ApiError(409, 'DEVICE_COMMAND_PENDING', '该设备仍有未完成的远程联调命令，请等待设备回报后再操作');
    }

    await appendLog({
      type: 'COMMAND',
      summary: `Operations command requested: ${input.intent}`,
      payload: { deviceId: input.deviceId, intent: input.intent, operator: input.operator, slots: input.slots ?? {}, reason: input.reason ?? 'admin quick control' },
    });
    return queueDeviceCommand({
      deviceId: input.deviceId,
      intent: input.intent,
      slots: { delivery: input.source ?? 'operations', ...(input.consumerUserId ? { consumerUserId: input.consumerUserId } : {}), ...input.slots },
      status: 'QUEUED',
      safetyDecision: 'APPROVED',
      completedAt: null,
    });
  });
  let published = false;
  try {
    published = await publishQueuedDeviceCommand(command);
  } catch {
    // A transport error does not prove that the device did not receive the command.
  }
  if (!published) {
    return { command, published: false, execution: 'DELIVERY_UNCONFIRMED' as const };
  }
  return { command, published: true, execution: 'PENDING_DEVICE_RESULT' as const };
}

export async function requestOperationsDeviceDisconnect(input: {
  deviceId: string;
  confirmDeviceId: string;
  reason: string;
  operator: string;
}) {
  if (input.confirmDeviceId !== input.deviceId) {
    throw new ApiError(422, 'DEVICE_CONFIRMATION_MISMATCH', '确认的设备 ID 与目标设备不一致');
  }
  const device = await getDevice(input.deviceId);
  if (device.id === CLOUD_SIMULATOR_ID) {
    throw new ApiError(409, 'DEVICE_DISCONNECT_UNSUPPORTED', '模拟设备不支持远程断开');
  }
  if (!getMqttGatewayStatus().connected || devicePresence.mqttStatus(input.deviceId) !== 'ONLINE') {
    throw new ApiError(409, 'DEVICE_NOT_CONNECTED', '设备当前未在线，无法断开连接');
  }
  const requestId = randomUUID();
  await appendLog({
    type: 'COMMAND',
    summary: 'Operations MQTT session disconnect requested',
    payload: { deviceId: input.deviceId, operator: input.operator, reason: input.reason, requestId },
  });
  try {
    await publishDeviceDisconnectRequest(input.deviceId, requestId);
    return { requestId, requested: true, connectionClosed: 'UNCONFIRMED' as const, mayReconnect: true };
  } catch {
    // A failed publish callback cannot prove the broker did not receive the request.
    return { requestId, requested: false, connectionClosed: 'UNCONFIRMED' as const, mayReconnect: true };
  }
}
