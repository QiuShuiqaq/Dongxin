import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'dotenv';
import { provisionCloudSimulator, SIMULATOR_ID, SIMULATOR_MODEL } from './provision-cloud-simulator.mjs';
import { runCloudSimulator, simulatorTopic, validateSimulatorCredentials } from './verify-cloud-simulator.mjs';

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'dongxin-cloud-sim-'));
  const configDir = join(directory, 'runtime');
  const privateDir = join(directory, 'private');
  const backupDir = join(directory, 'backups');
  await Promise.all([mkdir(configDir), mkdir(privateDir, { mode: 0o700 })]);
  const apiPath = join(configDir, 'api.env');
  const mqttPath = join(configDir, 'mqtt.env');
  const secretOut = join(privateDir, 'simulator.json');
  const apiOriginal = 'DONGXIN_PILOT_JSON_MODE=acknowledge-local-json-limits\nDEVICE_AUTH_BACKEND=json\nDEVICE_HTTP_CREDENTIALS={"DX-PILOT-001":"live-http-secret-unchanged"}\n';
  const mqttOriginal = 'MQTT_BROKER_MODE=production\nMQTT_DEVICE_AUTH_BACKEND=json\nMQTT_DEVICE_CREDENTIALS={"DX-PILOT-001":"live-mqtt-secret-unchanged"}\n';
  await Promise.all([
    writeFile(apiPath, apiOriginal, { mode: 0o600 }),
    writeFile(mqttPath, mqttOriginal, { mode: 0o600 }),
  ]);
  return {
    directory, apiPath, mqttPath, backupDir, secretOut, apiOriginal, mqttOriginal,
    cleanup: async () => {
      const absolute = resolve(directory);
      assert.ok(absolute.startsWith(`${resolve(tmpdir())}\\`) || absolute.startsWith(`${resolve(tmpdir())}/`));
      await rm(absolute, { recursive: true, force: true });
    },
  };
}

test('simulator provisioning dry run has no side effects and preserves the live pilot', async () => {
  const paths = await fixture();
  try {
    const result = await provisionCloudSimulator(paths);
    assert.deepEqual(result, { deviceId: SIMULATOR_ID, existingHttpDevices: 1,
      existingMqttDevices: 1, applied: false });
    assert.equal(await readFile(paths.apiPath, 'utf8'), paths.apiOriginal);
    assert.equal(await readFile(paths.mqttPath, 'utf8'), paths.mqttOriginal);
    await assert.rejects(() => stat(paths.secretOut), { code: 'ENOENT' });
    await assert.rejects(() => stat(paths.backupDir), { code: 'ENOENT' });
  } finally { await paths.cleanup(); }
});

test('simulator provisioning appends independent secrets and refuses implicit rotation', async () => {
  const paths = await fixture();
  try {
    const result = await provisionCloudSimulator({ ...paths, apply: true });
    assert.equal(result.applied, true);
    const secrets = validateSimulatorCredentials(JSON.parse(await readFile(paths.secretOut, 'utf8')));
    const apiMap = JSON.parse(parse(await readFile(paths.apiPath, 'utf8')).DEVICE_HTTP_CREDENTIALS);
    const mqttMap = JSON.parse(parse(await readFile(paths.mqttPath, 'utf8')).MQTT_DEVICE_CREDENTIALS);
    assert.equal(apiMap['DX-PILOT-001'], 'live-http-secret-unchanged');
    assert.equal(mqttMap['DX-PILOT-001'], 'live-mqtt-secret-unchanged');
    assert.equal(apiMap[SIMULATOR_ID], secrets.httpSecret);
    assert.equal(mqttMap[SIMULATOR_ID], secrets.mqttSecret);
    assert.equal(await readFile(result.apiBackup, 'utf8'), paths.apiOriginal);
    assert.equal(await readFile(result.mqttBackup, 'utf8'), paths.mqttOriginal);
    if (process.platform !== 'win32') assert.equal((await stat(paths.secretOut)).mode & 0o077, 0);
    await assert.rejects(() => provisionCloudSimulator({ ...paths, apply: true }), /already exists/);
  } finally { await paths.cleanup(); }
});

test('simulator provisioning rejects mismatched backend and secret in runtime directory', async () => {
  const paths = await fixture();
  try {
    await assert.rejects(() => provisionCloudSimulator({ ...paths, secretOut: join(paths.directory, 'runtime', 'secret.json') }), /outside runtime configuration/);
    await writeFile(paths.mqttPath, paths.mqttOriginal.replace('MQTT_DEVICE_AUTH_BACKEND=json', 'MQTT_DEVICE_AUTH_BACKEND=postgres'), { mode: 0o600 });
    await assert.rejects(() => provisionCloudSimulator(paths), /MQTT_DEVICE_AUTH_BACKEND must be json/);
  } finally { await paths.cleanup(); }
});

test('simulator provisioning refuses a secret inside the release repository', async () => {
  const paths = await fixture();
  try {
    const releaseRoot = fileURLToPath(new URL('../', import.meta.url));
    await assert.rejects(() => provisionCloudSimulator({
      ...paths, secretOut: join(releaseRoot, 'never-create-cloud-sim-secret.json'),
    }), /outside the release repository/);
  } finally { await paths.cleanup(); }
});

test('cloud simulator uses only registration and telemetry, then reports offline', async () => {
  const credentials = { deviceId: SIMULATOR_ID, model: SIMULATOR_MODEL,
    httpSecret: 'a'.repeat(64), mqttSecret: 'b'.repeat(64) };
  const events = [];
  let validProbes = 0;
  const transport = {
    httpStatus: async (_id, secret) => {
      events.push(['http', secret ? secret === credentials.httpSecret ? 'valid' : 'invalid' : 'missing']);
      if (secret !== credentials.httpSecret) return 401;
      return validProbes++ === 0 ? 404 : 200;
    },
    connect: async (secret) => { assert.equal(secret, credentials.mqttSecret); events.push(['connect']); return {}; },
    publish: async (_client, type, data) => { events.push([type, data]); assert.match(simulatorTopic(type), /\/up\/(register|heartbeat|state|status)$/); },
    close: async () => events.push(['close']),
    delay: async () => events.push(['delay']),
  };
  const result = await runCloudSimulator(credentials, transport);
  assert.equal(result.mqttRegistered, true);
  assert.deepEqual(events.map(([type]) => type),
    ['http', 'http', 'connect', 'register', 'http', 'delay', 'http', 'heartbeat', 'state', 'state', 'close']);
  assert.equal(events.at(-2)[1].state.isOnline, false);
  assert.throws(() => simulatorTopic('command'), /non-control telemetry/);
  assert.throws(() => validateSimulatorCredentials({ ...credentials, mqttSecret: credentials.httpSecret }), /non-independent/);
});

test('cloud simulator rejects bad HTTPS authentication before MQTT and still closes on later errors', async () => {
  const credentials = { deviceId: SIMULATOR_ID, model: SIMULATOR_MODEL,
    httpSecret: 'a'.repeat(64), mqttSecret: 'b'.repeat(64) };
  let connected = false;
  await assert.rejects(() => runCloudSimulator(credentials, {
    httpStatus: async () => 200,
    connect: async () => { connected = true; return {}; },
  }), /did not reject/);
  assert.equal(connected, false);
  const published = [];
  let closed = false;
  await assert.rejects(() => runCloudSimulator(credentials, {
    httpStatus: async (_id, secret) => secret === credentials.httpSecret ? 500 : 401,
    connect: async () => ({}),
    publish: async (_client, type, data) => published.push([type, data]),
    close: async () => { closed = true; },
    delay: async () => {},
  }), /unexpected HTTP 500/);
  assert.equal(closed, true);
  assert.equal(published.at(-1)[1].state.isOnline, false);
});

test('CLI dry run does not connect or reveal credentials', async () => {
  const paths = await fixture();
  try {
    await provisionCloudSimulator({ ...paths, apply: true });
    const secrets = JSON.parse(await readFile(paths.secretOut, 'utf8'));
    const script = fileURLToPath(new URL('./verify-cloud-simulator.mjs', import.meta.url));
    const dryRun = spawnSync(process.execPath, [script, '--secret-file', paths.secretOut], { encoding: 'utf8' });
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.match(dryRun.stdout, /Dry run:.*No network request was made/);
    assert.doesNotMatch(dryRun.stdout + dryRun.stderr, new RegExp(`${secrets.httpSecret}|${secrets.mqttSecret}`));
    const notConfirmed = spawnSync(process.execPath, [script, '--secret-file', paths.secretOut, '--execute', 'WRONG-ID'], { encoding: 'utf8' });
    assert.notEqual(notConfirmed.status, 0);
    assert.match(notConfirmed.stderr, /Usage:/);
  } finally { await paths.cleanup(); }
});
