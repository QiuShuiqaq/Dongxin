import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { getDeviceState, patchDeviceState } from '../deviceSimulator.js';
import { cloudStateToDeviceStatePatch, initialDeviceStateFromCloud } from './deviceCloudState.js';

test('a physical device has unknown sensors until measurements arrive', () => {
  const deviceId = `physical-${randomUUID()}`;
  patchDeviceState({ isOnline: true }, deviceId);
  const state = getDeviceState(deviceId);
  assert.equal(state.ambientTemperature, null);
  assert.equal(state.humidity, null);
  assert.equal(state.hasOccupancy, null);
  assert.equal(getDeviceState().ambientTemperature, 26);
  assert.equal(getDeviceState().hasOccupancy, true);
});

test('partial reconnect reports preserve measurements, explicit invalidation clears them', () => {
  const deviceId = `physical-${randomUUID()}`;
  patchDeviceState({ ambientTemperature: 24, humidity: 60, hasOccupancy: true }, deviceId);
  const apply = (report: Parameters<typeof cloudStateToDeviceStatePatch>[0]) =>
    patchDeviceState(cloudStateToDeviceStatePatch(report, getDeviceState(deviceId)), deviceId);
  assert.equal(apply({ isOnline: true }).hasOccupancy, true);
  const invalid = apply({ ambientTemperature: null, humidity: null, hasOccupancy: null });
  assert.equal(invalid.ambientTemperature, null);
  assert.equal(invalid.humidity, null);
  assert.equal(invalid.hasOccupancy, null);
  assert.equal(apply({ light: 'on' }).ambientTemperature, null);
  assert.equal(apply({ ambientTemperature: 0, humidity: 0, hasOccupancy: false }).hasOccupancy, false);
  assert.equal(getDeviceState(deviceId).ambientTemperature, 0);
  assert.equal(getDeviceState(deviceId).humidity, 0);
});

test('a first full cloud report can explicitly declare unavailable sensors', () => {
  const state = initialDeviceStateFromCloud({
    isOnline: true, power: 'off', light: 'off', heater: 'off', ventilation: 'off',
    fan: 'off', swing: 'off', dry: 'off', bathMode: 'off', constantTemperature: 'off',
    targetTemperature: 40, ambientTemperature: null, humidity: null,
    hasOccupancy: null, faultCode: null,
  });
  assert.equal(state.ambientTemperature, null);
  assert.equal(state.humidity, null);
  assert.equal(state.hasOccupancy, null);
});
