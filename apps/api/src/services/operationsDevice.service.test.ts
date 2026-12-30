import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

let capabilities: Record<string, boolean> = {};
let connected = true;
let published = true;
let queued = 0;
let audited = 0;
let auditPayloads: Record<string, unknown>[] = [];
let publishCalls = 0;
let disconnectCalls = 0;
let currentModel = 'DX-AI-BATH-01';
let currentProtocol: 'HTTP' | 'MQTT' = 'MQTT';
let currentStatus: 'ONLINE' | 'OFFLINE' | 'FAULT' = 'ONLINE';
let activeModes: string[] = [];
let mqttPresenceStatus: 'ONLINE' | 'OFFLINE' | 'UNKNOWN' = 'ONLINE';
let commands: Array<{ id: string; deviceId: string; status: string; createdAt: string; slots: { delivery?: string } }> = [];
let historyReads = 0;
const replace = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports });

replace('../repositories/system.repository.js', {
  listDeviceCommands: async () => { historyReads++; return commands; },
  listDeviceEvents: async () => { historyReads++; return []; },
});
replace('../runtime/devicePresence.js', { devicePresence: { mqttStatus: () => mqttPresenceStatus } });
replace('./mqttGateway.service.js', {
  getMqttGatewayStatus: () => ({ connected }),
  publishQueuedDeviceCommand: async () => { publishCalls++; return published; },
  publishDeviceDisconnectRequest: async () => { disconnectCalls++; },
});
replace('./deviceRegistry.service.js', {
  getDevice: async (deviceId: string) => ({ id: deviceId, model: currentModel, protocol: currentProtocol, status: currentStatus, capabilities }),
  getDeviceState: async () => ({ activeModes }),
  queueDeviceCommand: async (command: { deviceId: string; status: string; slots: { delivery?: string } }) => {
    queued++;
    const record = { ...command, id: `command-${queued}`, createdAt: new Date().toISOString() };
    commands.push(record);
    return record;
  },
});
replace('./log.service.js', { appendLog: async (entry: { payload: Record<string, unknown> }) => { audited++; auditPayloads.push(entry.payload); } });
const service = await import('./operationsDevice.service.js');
const input = { deviceId: 'DX-001', confirmDeviceId: 'DX-001', intent: 'LIGHT_ON' as const, reason: '现场维修测试', operator: 'admin', operatorConfirmedOnsite: true as const };

test('consumer status path does not read event or command history', async () => {
  historyReads = 0;
  const result = await service.getOperationsDeviceStatus('DX-001');
  assert.equal(result.device.id, 'DX-001');
  assert.equal(historyReads, 0);
  await service.getOperationsDeviceDiagnostics('DX-001');
  assert.equal(historyReads, 2);
});

test('online receive-only firmware cannot be commanded', async () => {
  capabilities = { mqttCommand: false, stm32LightControl: false };
  commands = [];
  queued = audited = publishCalls = 0;
  const diagnostics = await service.getOperationsDeviceDiagnostics('DX-001');
  assert.equal(diagnostics.connection.canSendCommand, false);
  assert.equal(diagnostics.connection.commandCapabilities.LIGHT_ON, false);
  await assert.rejects(service.issueOperationsDeviceCommand(input), /未声明支持/);
  assert.equal(queued, 0);
  assert.equal(audited, 0);
  assert.equal(publishCalls, 0);
});

test('id, onsite and current broker checks happen before any command', async () => {
  capabilities = { mqttCommand: true, stm32LightControl: true };
  commands = [];
  queued = audited = publishCalls = 0;
  await assert.rejects(service.issueOperationsDeviceCommand({ ...input, confirmDeviceId: 'DX-002' }), /不一致/);
  await assert.rejects(service.issueOperationsDeviceCommand({ ...input, operatorConfirmedOnsite: false } as never), /现场/);
  connected = false;
  await assert.rejects(service.issueOperationsDeviceCommand(input), /未在线/);
  connected = true;
  assert.equal(queued, 0);
  assert.equal(audited, 0);
  assert.equal(publishCalls, 0);
});

test('a later HTTP registration does not hide an active MQTT control session', async () => {
  currentProtocol = 'HTTP';
  currentStatus = 'ONLINE';
  mqttPresenceStatus = 'ONLINE';
  capabilities = { mqttCommand: true, stm32LightControl: true };
  commands = [];
  queued = audited = publishCalls = disconnectCalls = 0;
  connected = published = true;
  try {
    const diagnostics = await service.getOperationsDeviceDiagnostics('DX-001');
    assert.equal(diagnostics.device.protocol, 'HTTP');
    assert.equal(diagnostics.connection.protocol, 'MQTT');
    assert.equal(diagnostics.connection.status, 'ONLINE');
    assert.equal(diagnostics.connection.canSendCommand, true);

    const result = await service.issueOperationsDeviceCommand(input);
    assert.equal(result.execution, 'PENDING_DEVICE_RESULT');
    assert.equal(queued, 1);
    assert.equal(publishCalls, 1);
    const disconnect = await service.requestOperationsDeviceDisconnect({
      deviceId: 'DX-001', confirmDeviceId: 'DX-001', reason: 'Onsite network test', operator: 'admin',
    });
    assert.equal(disconnect.requested, true);
    assert.equal(disconnectCalls, 1);
  } finally {
    currentProtocol = 'MQTT';
  }
});

test('stale profile online status never permits commands without MQTT presence', async () => {
  currentProtocol = 'MQTT';
  currentStatus = 'ONLINE';
  capabilities = { mqttCommand: true, stm32LightControl: true };
  commands = [];
  queued = audited = publishCalls = disconnectCalls = 0;
  connected = true;
  try {
    for (const state of ['OFFLINE', 'UNKNOWN'] as const) {
      mqttPresenceStatus = state;
      const diagnostics = await service.getOperationsDeviceDiagnostics('DX-001');
      assert.equal(diagnostics.connection.status, state);
      assert.equal(diagnostics.connection.canSendCommand, false);
      await assert.rejects(service.issueOperationsDeviceCommand(input), { code: 'DEVICE_NOT_CONNECTED' });
      await assert.rejects(service.requestOperationsDeviceDisconnect({
        deviceId: 'DX-001', confirmDeviceId: 'DX-001', reason: 'Onsite network test', operator: 'admin',
      }), { code: 'DEVICE_NOT_CONNECTED' });
    }
    assert.equal(queued, 0);
    assert.equal(audited, 0);
    assert.equal(publishCalls, 0);
    assert.equal(disconnectCalls, 0);
  } finally {
    mqttPresenceStatus = 'ONLINE';
  }
});

test('ventilation requires its explicit firmware capability, not the broad air flag', async () => {
  capabilities = { mqttCommand: true, stm32LightControl: true, stm32AirControl: true };
  commands = [];
  queued = audited = publishCalls = 0;
  let diagnostics = await service.getOperationsDeviceDiagnostics('DX-001');
  assert.equal(diagnostics.connection.commandCapabilities.VENTILATION_ON, false);
  await assert.rejects(service.issueOperationsDeviceCommand({ ...input, intent: 'VENTILATION_ON' }),
    { code: 'DEVICE_COMMAND_UNSUPPORTED' });
  assert.equal(queued, 0);

  capabilities.stm32VentilationControl = true;
  diagnostics = await service.getOperationsDeviceDiagnostics('DX-001');
  assert.equal(diagnostics.connection.commandCapabilities.VENTILATION_ON, true);
  assert.equal(diagnostics.connection.commandCapabilities.VENTILATION_OFF, true);
  assert.equal(audited, 0);
  assert.equal(publishCalls, 0);
});

test('publish is not execution confirmation, and ambiguous delivery keeps its command', async () => {
  capabilities = { mqttCommand: true, stm32LightControl: true, stm32VentilationControl: false };
  commands = [];
  queued = audited = publishCalls = 0;
  const diagnostics = await service.getOperationsDeviceDiagnostics('DX-001');
  assert.equal(diagnostics.connection.canSendCommand, true);
  assert.equal(diagnostics.connection.commandCapabilities.VENTILATION_ON, false);
  await assert.rejects(service.issueOperationsDeviceCommand({ ...input, intent: 'VENTILATION_ON' }), /未声明支持/);
  published = true;
  const delivered = await service.issueOperationsDeviceCommand(input);
  assert.equal(delivered.execution, 'PENDING_DEVICE_RESULT');
  assert.equal(delivered.command.status, 'QUEUED');
  commands[0]!.status = 'APPLIED';
  published = false;
  const uncertain = await service.issueOperationsDeviceCommand(input);
  assert.equal(uncertain.execution, 'DELIVERY_UNCONFIRMED');
  assert.equal(uncertain.command.status, 'QUEUED');
  assert.equal(queued, 2);
  assert.equal(audited, 2);
  assert.equal(publishCalls, 2);
  await assert.rejects(service.issueOperationsDeviceCommand({ ...input, intent: 'LIGHT_OFF' }),
    { code: 'DEVICE_COMMAND_PENDING' });
  assert.equal(queued, 2);
  assert.equal(audited, 2);
  assert.equal(publishCalls, 2);
});

test('disconnect requests target only the current MQTT session and are audited', async () => {
  connected = true;
  disconnectCalls = audited = 0;
  await assert.rejects(service.requestOperationsDeviceDisconnect({
    deviceId: 'DX-001', confirmDeviceId: 'DX-002', reason: '现场排查连接', operator: 'admin',
  }), /不一致/);
  assert.equal(disconnectCalls, 0);
  const result = await service.requestOperationsDeviceDisconnect({
    deviceId: 'DX-001', confirmDeviceId: 'DX-001', reason: '现场排查连接', operator: 'admin',
  });
  assert.equal(result.requested, true);
  assert.equal(result.connectionClosed, 'UNCONFIRMED');
  assert.equal(result.mayReconnect, true);
  assert.equal(disconnectCalls, 1);
  assert.equal(audited, 1);
});

test('cloud simulator cannot be remotely controlled or disconnected even if it claims command capability', async () => {
  const currentDeviceId = 'DX-SIM-CLOUD-001';
  currentModel = 'DX-CLOUD-SIMULATOR';
  capabilities = { mqttCommand: true, stm32LightControl: true };
  commands = [];
  queued = audited = publishCalls = disconnectCalls = 0;
  try {
    const diagnostics = await service.getOperationsDeviceDiagnostics(currentDeviceId);
    assert.equal(diagnostics.connection.canSendCommand, false);
    assert.equal(diagnostics.connection.commandCapabilities.LIGHT_ON, false);
    await assert.rejects(service.issueOperationsDeviceCommand({
      ...input, deviceId: currentDeviceId, confirmDeviceId: currentDeviceId,
    }), { code: 'DEVICE_COMMAND_UNSUPPORTED' });
    await assert.rejects(service.requestOperationsDeviceDisconnect({
      deviceId: currentDeviceId, confirmDeviceId: currentDeviceId, reason: 'Cloud simulator test', operator: 'admin',
    }), { code: 'DEVICE_DISCONNECT_UNSUPPORTED' });
    currentModel = 'DX-AI-BATH-01';
    await assert.rejects(service.issueOperationsDeviceCommand({
      ...input, deviceId: currentDeviceId, confirmDeviceId: currentDeviceId,
    }), { code: 'DEVICE_COMMAND_UNSUPPORTED' });
    await assert.rejects(service.requestOperationsDeviceDisconnect({
      deviceId: currentDeviceId, confirmDeviceId: currentDeviceId, reason: 'Cloud simulator test', operator: 'admin',
    }), { code: 'DEVICE_DISCONNECT_UNSUPPORTED' });
    assert.equal(queued, 0);
    assert.equal(audited, 0);
    assert.equal(publishCalls, 0);
    assert.equal(disconnectCalls, 0);
  } finally {
    currentModel = 'DX-AI-BATH-01';
  }
});

test('a queued operations command blocks a second command for the same device until completion', async () => {
  capabilities = { mqttCommand: true, stm32LightControl: true };
  commands = [];
  queued = audited = publishCalls = 0;
  published = true;
  await service.issueOperationsDeviceCommand(input);
  await assert.rejects(service.issueOperationsDeviceCommand({ ...input, intent: 'LIGHT_OFF' }), { code: 'DEVICE_COMMAND_PENDING' });
  assert.equal(queued, 1);
  assert.equal(audited, 1);
  assert.equal(publishCalls, 1);

  commands[0]!.status = 'APPLIED';
  await service.issueOperationsDeviceCommand({ ...input, intent: 'LIGHT_OFF' });
  assert.equal(queued, 2);
  assert.equal(publishCalls, 2);
});

test('consumer and operations controls share one pending-command guard', async () => {
  capabilities = { mqttCommand: true, stm32LightControl: true };
  commands = [];
  queued = audited = publishCalls = 0;
  published = true;
  await service.issueOperationsDeviceCommand({ ...input, source: 'consumer', consumerUserId: 'user-1' });
  assert.equal(commands[0]?.slots.delivery, 'consumer');
  await assert.rejects(service.issueOperationsDeviceCommand({ ...input, intent: 'LIGHT_OFF' }), { code: 'DEVICE_COMMAND_PENDING' });
  assert.equal(queued, 1);
  commands[0]!.status = 'APPLIED';
  await service.issueOperationsDeviceCommand({ ...input, intent: 'LIGHT_OFF' });
  assert.equal(queued, 2);
});

test('concurrent same-device requests serialize, while another device is not blocked', async () => {
  capabilities = { mqttCommand: true, stm32LightControl: true };
  commands = [];
  queued = audited = publishCalls = 0;
  published = true;
  const attempts = await Promise.allSettled([
    service.issueOperationsDeviceCommand(input),
    service.issueOperationsDeviceCommand({ ...input, intent: 'LIGHT_OFF' }),
    service.issueOperationsDeviceCommand({ ...input, deviceId: 'DX-002', confirmDeviceId: 'DX-002' }),
  ]);
  assert.equal(attempts.filter((result) => result.status === 'fulfilled').length, 2);
  assert.equal(attempts.filter((result) => result.status === 'rejected' &&
    result.reason?.code === 'DEVICE_COMMAND_PENDING').length, 1);
  assert.equal(queued, 2);
  assert.deepEqual(new Set(commands.map((command) => command.deviceId)), new Set(['DX-001', 'DX-002']));
});

test('expired queued operations commands do not block a new command', async () => {
  capabilities = { mqttCommand: true, stm32LightControl: true };
  commands = [{ id: 'expired', deviceId: 'DX-001', status: 'QUEUED',
    createdAt: new Date(Date.now() - 61_000).toISOString(), slots: { delivery: 'operations' } }];
  queued = audited = publishCalls = 0;
  published = true;
  await service.issueOperationsDeviceCommand(input);
  assert.equal(queued, 1);
  assert.equal(publishCalls, 1);
});

test('admin quick controls require their own firmware capability and retain an operator audit', async () => {
  capabilities = {
    mqttCommand: true,
    stm32LightControl: true,
    stm32VentilationControl: true,
    stm32FanControl: true,
    stm32SwingControl: true,
    stm32HeaterOffControl: true,
    stm32DryOffControl: true,
    stm32StandbyControl: true,
  };
  commands = [];
  audited = queued = publishCalls = 0;
  auditPayloads = [];
  published = connected = true;
  const diagnostics = await service.getOperationsDeviceDiagnostics('DX-001');
  for (const intent of ['LIGHT_ON', 'LIGHT_OFF', 'VENTILATION_ON', 'VENTILATION_OFF',
    'FAN_ON', 'FAN_OFF', 'SWING_ON', 'SWING_OFF', 'HEAT_WEAK_OFF', 'HEAT_STRONG_OFF',
    'DRY_OFF', 'STANDBY'] as const) {
    assert.equal(diagnostics.connection.commandCapabilities[intent], true, intent);
  }
  for (const intent of ['HEAT_WEAK_ON', 'HEAT_STRONG_ON', 'DRY_ON', 'SET_TIMER'] as const) {
    assert.equal(diagnostics.connection.commandCapabilities[intent], false, intent);
    await assert.rejects(service.issueOperationsDeviceCommand({ deviceId: 'DX-001', intent, operator: 'admin' }),
      { code: 'DEVICE_COMMAND_UNSUPPORTED' });
  }
  assert.equal(queued, 0);
  assert.equal(audited, 0);

  const result = await service.issueOperationsDeviceCommand({ deviceId: 'DX-001', intent: 'FAN_ON', operator: 'admin' });
  assert.equal(result.execution, 'PENDING_DEVICE_RESULT');
  assert.equal(queued, 1);
  assert.equal(publishCalls, 1);
  assert.deepEqual(auditPayloads[0], {
    deviceId: 'DX-001', intent: 'FAN_ON', operator: 'admin', slots: {}, reason: 'admin quick control',
  });
});

test('unverified heating and timer stay disabled even if a firmware advertises them', async () => {
  capabilities = { mqttCommand: true, stm32HeaterOnControl: true, stm32DryOnControl: true, stm32TimerControl: true };
  commands = [];
  queued = audited = publishCalls = 0;
  const diagnostics = await service.getOperationsDeviceDiagnostics('DX-001');
  for (const intent of ['HEAT_WEAK_ON', 'HEAT_STRONG_ON', 'DRY_ON', 'SET_TIMER'] as const) {
    assert.equal(diagnostics.connection.commandCapabilities[intent], false, intent);
    await assert.rejects(service.issueOperationsDeviceCommand({ deviceId: 'DX-001', intent, operator: 'admin' }),
      { code: 'DEVICE_COMMAND_UNSUPPORTED' });
  }
  assert.equal(queued, 0);
  assert.equal(publishCalls, 0);
});

test('timer duration is persisted only after both server and firmware explicitly enable timer control', async () => {
  capabilities = { mqttCommand: true, stm32TimerControl: true };
  commands = [];
  queued = audited = publishCalls = 0;
  published = connected = true;
  const prior = process.env.OPERATIONS_TIMER_CONTROL_VERIFIED;
  process.env.OPERATIONS_TIMER_CONTROL_VERIFIED = 'true';
  try {
    for (const durationMinutes of [0, -1, 121, 1.5]) {
      await assert.rejects(service.issueOperationsDeviceCommand({
        deviceId: 'DX-001', intent: 'SET_TIMER', slots: { durationMinutes }, operator: 'admin',
      }), { code: 'INVALID_TIMER_DURATION' });
    }
    assert.equal(queued, 0);
    assert.equal(publishCalls, 0);
    const result = await service.issueOperationsDeviceCommand({
      deviceId: 'DX-001', intent: 'SET_TIMER', slots: { durationMinutes: 30 }, operator: 'admin',
    });
    assert.equal(result.command.slots.durationMinutes, 30);
    assert.equal(result.command.slots.delivery, 'operations');
    assert.equal(publishCalls, 1);
  } finally {
    if (prior === undefined) delete process.env.OPERATIONS_TIMER_CONTROL_VERIFIED;
    else process.env.OPERATIONS_TIMER_CONTROL_VERIFIED = prior;
  }
});

test('reported heating blocks fan shutdown and ventilation; swing requires airflow', async () => {
  capabilities = { mqttCommand: true, stm32FanControl: true, stm32VentilationControl: true, stm32SwingControl: true };
  commands = [];
  queued = audited = publishCalls = 0;
  connected = published = true;
  try {
    for (const mode of ['HEAT_WEAK_ON', 'HEAT_STRONG_ON', 'DRY_ON']) {
      activeModes = [mode];
      for (const intent of ['FAN_OFF', 'VENTILATION_ON'] as const) {
        await assert.rejects(service.issueOperationsDeviceCommand({ deviceId: 'DX-001', intent, operator: 'admin' }),
          { code: 'DEVICE_COMMAND_UNSAFE_STATE' });
      }
    }
    activeModes = [];
    await assert.rejects(service.issueOperationsDeviceCommand({ deviceId: 'DX-001', intent: 'SWING_ON', operator: 'admin' }),
      { code: 'DEVICE_COMMAND_UNSAFE_STATE' });
    assert.equal(queued, 0);
    assert.equal(audited, 0);
    assert.equal(publishCalls, 0);

    activeModes = ['FAN_ON'];
    const result = await service.issueOperationsDeviceCommand({ deviceId: 'DX-001', intent: 'SWING_ON', operator: 'admin' });
    assert.equal(result.execution, 'PENDING_DEVICE_RESULT');
  } finally {
    activeModes = [];
  }
});

test('heating and drying start require one explicit onsite confirmation; ordinary commands do not', async () => {
  capabilities = {
    mqttCommand: true,
    stm32LightControl: true,
    stm32HeaterOnControl: true,
    stm32DryOnControl: true,
  };
  commands = [];
  queued = audited = publishCalls = 0;
  connected = published = true;
  const prior = process.env.OPERATIONS_HEATING_CONTROL_VERIFIED;
  process.env.OPERATIONS_HEATING_CONTROL_VERIFIED = 'true';
  try {
    for (const intent of ['HEAT_WEAK_ON', 'HEAT_STRONG_ON', 'DRY_ON'] as const) {
      await assert.rejects(service.issueOperationsDeviceCommand({ deviceId: 'DX-001', intent, operator: 'admin' }),
        { code: 'ONSITE_CONFIRMATION_REQUIRED' });
    }
    assert.equal(queued, 0);
    assert.equal(audited, 0);
    assert.equal(publishCalls, 0);

    await service.issueOperationsDeviceCommand({ deviceId: 'DX-001', intent: 'LIGHT_ON', operator: 'admin' });
    assert.equal(queued, 1);
    commands[0]!.status = 'APPLIED';
    await service.issueOperationsDeviceCommand({
      deviceId: 'DX-001', intent: 'HEAT_WEAK_ON', operator: 'admin', operatorConfirmedOnsite: true,
    });
    assert.equal(queued, 2);
    assert.equal(audited, 2);
    assert.equal(publishCalls, 2);
  } finally {
    if (prior === undefined) delete process.env.OPERATIONS_HEATING_CONTROL_VERIFIED;
    else process.env.OPERATIONS_HEATING_CONTROL_VERIFIED = prior;
  }
});
