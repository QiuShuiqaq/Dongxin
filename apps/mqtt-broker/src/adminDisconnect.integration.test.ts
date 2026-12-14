import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import mqtt, { type MqttClient } from 'mqtt';
import { BROKER_DISCONNECT_TOPIC } from './identity.js';

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test port');
  server.close();
  await once(server, 'close');
  return address.port;
}

function connect(url: string, clientId: string, username: string, password: string): Promise<MqttClient> {
  return new Promise((resolve, reject) => {
    const client = mqtt.connect(url, { clientId, username, password, reconnectPeriod: 0, connectTimeout: 3000 });
    client.once('connect', () => resolve(client));
    client.once('error', reject);
  });
}

test('administrator request closes only the selected MQTT session', { timeout: 15_000 }, async () => {
  const port = await freePort();
  const url = `mqtt://127.0.0.1:${port}`;
  const script = fileURLToPath(new URL('./index.ts', import.meta.url));
  const broker = spawn(process.execPath, ['--import', 'tsx', script], {
    env: {
      ...process.env,
      NODE_ENV: 'test', MQTT_BROKER_MODE: 'development', MQTT_HOST: '127.0.0.1', MQTT_PORT: String(port),
      MQTT_GATEWAY_USERNAME: 'gateway', MQTT_GATEWAY_PASSWORD: 'test-gateway-secret',
      MQTT_DEVICE_CREDENTIALS: JSON.stringify({ 'DX-TEST-A': 'test-device-secret-aaaaaaaa', 'DX-TEST-B': 'test-device-secret-bbbbbbbb' }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Test broker startup timed out')), 5000);
    broker.stdout.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('Dongxin broker listening')) { clearTimeout(timer); resolve(); }
    });
    broker.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Test broker exited: ${code}`)); });
  });
  let deviceA: MqttClient | undefined;
  let deviceB: MqttClient | undefined;
  let gateway: MqttClient | undefined;
  try {
    await ready;
    deviceA = await connect(url, 'DX-TEST-A', 'DX-TEST-A', 'test-device-secret-aaaaaaaa');
    deviceB = await connect(url, 'DX-TEST-B', 'DX-TEST-B', 'test-device-secret-bbbbbbbb');
    gateway = await connect(url, 'dongxin-api-gateway', 'gateway', 'test-gateway-secret');
    const closed = new Promise<void>((resolve) => deviceA!.once('close', resolve));
    await new Promise<void>((resolve, reject) => gateway!.publish(BROKER_DISCONNECT_TOPIC,
      JSON.stringify({ requestId: randomUUID(), deviceId: 'DX-TEST-A' }), { qos: 1, retain: false },
      (error) => error ? reject(error) : resolve()));
    await closed;
    assert.equal(deviceA.connected, false);
    assert.equal(deviceB.connected, true);
  } finally {
    gateway?.end(true);
    deviceA?.end(true);
    deviceB?.end(true);
    broker.kill();
    if (broker.exitCode === null) await once(broker, 'exit');
  }
});
