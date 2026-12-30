#!/usr/bin/env node
// Public-path smoke test for one isolated, non-actuating simulated device.
import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { request } from 'node:https';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import mqtt from 'mqtt';
import { SIMULATOR_ID, SIMULATOR_MODEL } from './provision-cloud-simulator.mjs';

const HOST = 'api.zjdongxin.net';
const MQTT_PORT = 8883;
const HTTP_PORT = 443;
const UP_PREFIX = `dongxin/v1/devices/${SIMULATOR_ID}/up/`;

export function validateSimulatorCredentials(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      input.deviceId !== SIMULATOR_ID || input.model !== SIMULATOR_MODEL ||
      !/^[a-f0-9]{64}$/.test(input.httpSecret) ||
      !/^[a-f0-9]{64}$/.test(input.mqttSecret) ||
      input.httpSecret === input.mqttSecret) {
    throw new Error('Invalid or non-independent cloud simulator credentials');
  }
  return input;
}

async function readSimulatorCredentials(path) {
  const info = await lstat(path);
  if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
    throw new Error('Simulator credential file must be private (mode 0600)');
  }
  return validateSimulatorCredentials(JSON.parse(await readFile(path, 'utf8')));
}

export function simulatorEnvelope(data) {
  return {
    version: '1.0', messageId: `sim_${randomUUID()}`, deviceId: SIMULATOR_ID,
    sentAt: new Date().toISOString(), data,
  };
}

export function simulatorTopic(type) {
  if (!['register', 'heartbeat', 'state', 'status'].includes(type)) {
    throw new Error('Simulator may only publish non-control telemetry');
  }
  return `${UP_PREFIX}${type}`;
}

function publicHttpStatus(deviceId, secret) {
  return new Promise((resolve, reject) => {
    const headers = secret ? { 'X-Device-Id': deviceId, Authorization: `Bearer ${secret}` } : {};
    const call = request({
      hostname: HOST, port: HTTP_PORT, method: 'GET',
      path: `/api/device/v1/config?deviceId=${encodeURIComponent(deviceId)}`,
      headers, timeout: 5000, rejectUnauthorized: true,
    }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
      response.on('error', reject);
    });
    call.on('timeout', () => call.destroy(new Error('HTTP timeout')));
    call.on('error', reject);
    call.end();
  });
}

function connectPublicMqtt(secret) {
  return new Promise((resolve, reject) => {
    const will = {
      topic: simulatorTopic('status'),
      payload: JSON.stringify({
        version: '1.0', messageId: 'lwt', deviceId: SIMULATOR_ID,
        sentAt: 'broker', data: { state: { isOnline: false } },
      }),
      qos: 1, retain: false,
    };
    const client = mqtt.connect(`mqtts://${HOST}:${MQTT_PORT}`, {
      clientId: SIMULATOR_ID, username: SIMULATOR_ID, password: secret,
      servername: HOST, rejectUnauthorized: true, reconnectPeriod: 0,
      connectTimeout: 5000, keepalive: 30, clean: true, will,
    });
    let settled = false;
    client.once('connect', () => { settled = true; resolve(client); });
    client.on('error', (error) => {
      if (settled) return;
      settled = true;
      client.end(true);
      reject(error);
    });
    client.once('close', () => {
      if (settled) return;
      settled = true;
      reject(new Error('MQTT connection closed before authentication'));
    });
  });
}

function publishTelemetry(client, type, data) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MQTT publish timed out')), 5000);
    client.publish(simulatorTopic(type), JSON.stringify(simulatorEnvelope(data)),
      { qos: 1, retain: false }, (error) => {
        clearTimeout(timer);
        error ? reject(error) : resolve();
      });
  });
}

function closeMqtt(client) {
  return new Promise((resolve) => client.end(true, {}, resolve));
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runCloudSimulator(credentials, transport = {
  httpStatus: publicHttpStatus,
  connect: connectPublicMqtt,
  publish: publishTelemetry,
  close: closeMqtt,
  delay,
}) {
  validateSimulatorCredentials(credentials);
  if (await transport.httpStatus(SIMULATOR_ID) !== 401 ||
      await transport.httpStatus(SIMULATOR_ID, `${credentials.httpSecret}wrong`) !== 401) {
    throw new Error('Public device HTTPS did not reject missing or wrong credentials');
  }

  const client = await transport.connect(credentials.mqttSecret);
  let offlineSent = false;
  try {
    await transport.publish(client, 'register', {
      model: SIMULATOR_MODEL, firmwareVersion: 'cloud-sim-1.0.0',
      protocolVersion: '0.1', capabilities: { cloudSimulator: true, mqttCommand: false },
    });
    let registered = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      const status = await transport.httpStatus(SIMULATOR_ID, credentials.httpSecret);
      if (status === 200) { registered = true; break; }
      if (status !== 404) throw new Error(`Authenticated config returned unexpected HTTP ${status}`);
      await transport.delay(500);
    }
    if (!registered) throw new Error('MQTT registration was not visible through public HTTPS within 10 seconds');
    await transport.publish(client, 'heartbeat', { firmwareVersion: 'cloud-sim-1.0.0' });
    await transport.publish(client, 'state', { state: { isOnline: true }, reportedAt: new Date().toISOString() });
    await transport.publish(client, 'state', { state: { isOnline: false }, reportedAt: new Date().toISOString() });
    offlineSent = true;
    return { deviceId: SIMULATOR_ID, httpsAuthenticated: true, mqttRegistered: true, offlineSent: true };
  } finally {
    if (!offlineSent) {
      await transport.publish(client, 'state', { state: { isOnline: false }, reportedAt: new Date().toISOString() }).catch(() => {});
    }
    await transport.close(client).catch(() => {});
  }
}

async function main(args) {
  if (args.length < 2 || args[0] !== '--secret-file' || !isAbsolute(args[1]) ||
      !(args.length === 2 || (args.length === 4 && args[2] === '--execute' && args[3] === SIMULATOR_ID))) {
    throw new Error(`Usage: verify-cloud-simulator.mjs --secret-file ABSOLUTE_PRIVATE_JSON [--execute ${SIMULATOR_ID}]`);
  }
  const credentials = await readSimulatorCredentials(args[1]);
  if (args.length === 2) {
    console.log(`Dry run: ${credentials.deviceId} would use public HTTPS ${HOST}:${HTTP_PORT} and MQTTS ${HOST}:${MQTT_PORT} for registration, heartbeat, state and config only. No network request was made.`);
    return;
  }
  const result = await runCloudSimulator(credentials);
  console.log(`Public cloud simulator passed: ${result.deviceId}; HTTPS authentication and MQTTS registration confirmed. Telemetry was published; no command or audio topic was used.`);
}

if (process.argv[1] && await realpath(fileURLToPath(import.meta.url)) === await realpath(process.argv[1])) {
  try { await main(process.argv.slice(2)); }
  catch (error) {
    console.error(error instanceof Error && /^(Usage:|Invalid or non-independent|Simulator credential file must)/.test(error.message)
      ? error.message : 'Cloud simulator failed; inspect server-side diagnostics. Credentials were not logged.');
    process.exitCode = 1;
  }
}
