import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DeviceProfile } from '@dongxin/shared';
import { assertPilotDeviceLimit } from './pilotLimits.js';

const updatedAt = '2026-11-14T00:00:00.000Z';
const physical: DeviceProfile[] = Array.from({ length: 20 }, (_, index) => ({
  id: `DX-PILOT-${String(index + 1).padStart(3, '0')}`,
  name: `Pilot ${index + 1}`,
  model: 'DX-AI-BATH-01',
  protocol: 'MQTT',
  status: 'OFFLINE',
  createdAt: updatedAt,
  updatedAt,
}));
const simulator: DeviceProfile = {
  id: 'DX-SIM-CLOUD-001',
  name: 'Cloud simulator',
  model: 'DX-CLOUD-SIMULATOR',
  protocol: 'MQTT',
  status: 'OFFLINE',
  createdAt: updatedAt,
  updatedAt,
};
const production = { NODE_ENV: 'production', DONGXIN_PILOT_JSON_MODE: 'acknowledge-local-json-limits' };

test('cloud simulator identity does not consume the physical pilot limit', () => {
  assert.doesNotThrow(() => assertPilotDeviceLimit([...physical, simulator], production));
  assert.doesNotThrow(() => assertPilotDeviceLimit([...physical, { ...simulator, model: 'DX-AI-BATH-01' }], production));
  assert.throws(() => assertPilotDeviceLimit([...physical, { ...physical[0]!, id: 'DX-PILOT-021' }], production),
    /limited to 20 devices/);
});
