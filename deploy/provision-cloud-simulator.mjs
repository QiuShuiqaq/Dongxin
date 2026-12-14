#!/usr/bin/env node
// Adds one isolated test identity to the bounded JSON pilot; never changes a live device credential.
import { randomBytes } from 'node:crypto';
import { chown, lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'dotenv';

export const SIMULATOR_ID = 'DX-SIM-CLOUD-001';
export const SIMULATOR_MODEL = 'DX-CLOUD-SIMULATOR';
const LIVE_PILOT_ID = 'DX-PILOT-001';
const PILOT_LIMIT = 20;

function isWithin(parent, child) {
  const path = relative(resolve(parent), resolve(child));
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

async function privateFile(path) {
  const info = await lstat(path);
  if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
    throw new Error('Runtime configuration must be a private regular file (mode 0600)');
  }
  return { text: await readFile(path, 'utf8'), uid: info.uid, gid: info.gid };
}

function readCredentials(text, backendKey, credentialsKey) {
  const env = parse(text);
  if (env[backendKey] !== 'json') throw new Error(`${backendKey} must be json`);
  if ([...text.matchAll(new RegExp(`^${credentialsKey}=`, 'gm'))].length !== 1) {
    throw new Error(`Expected exactly one ${credentialsKey} line`);
  }
  let credentials;
  try { credentials = JSON.parse(env[credentialsKey]); }
  catch { throw new Error(`${credentialsKey} is not valid JSON`); }
  if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials) ||
      Object.entries(credentials).some(([id, secret]) =>
        !/^[A-Za-z0-9_-]{1,64}$/.test(id) || typeof secret !== 'string' || secret.length < 20)) {
    throw new Error(`${credentialsKey} must map valid device IDs to private credentials`);
  }
  return credentials;
}

function withCredentials(text, key, credentials) {
  const value = JSON.stringify(credentials);
  if (value.includes("'")) throw new Error('A credential cannot be safely quoted in the environment file');
  return text.replace(new RegExp(`^${key}=.*$`, 'm'), () => `${key}='${value}'`);
}

async function writePrivate(path, text, owner) {
  await writeFile(path, text, { flag: 'wx', mode: 0o600 });
  if (process.getuid?.() === 0 && owner && (owner.uid !== 0 || owner.gid !== 0)) {
    await chown(path, owner.uid, owner.gid);
  }
}

export async function provisionCloudSimulator({ apiPath, mqttPath, backupDir, secretOut, apply = false }) {
  if (![apiPath, mqttPath, backupDir, secretOut].every(isAbsolute) ||
      new Set([apiPath, mqttPath, backupDir, secretOut].map((path) => resolve(path))).size !== 4 ||
      [dirname(apiPath), dirname(mqttPath), backupDir].some((path) => isWithin(path, secretOut)) ||
      [apiPath, mqttPath].some((path) => isWithin(path, backupDir))) {
    throw new Error('Use distinct absolute paths; secret output must be outside runtime configuration and backups');
  }
  const repositoryRoot = await realpath(fileURLToPath(new URL('../', import.meta.url)));
  const secretParent = await realpath(dirname(secretOut));
  if (isWithin(repositoryRoot, secretParent)) throw new Error('Secret output must be outside the release repository');
  const secretParentInfo = await lstat(secretParent);
  if (!secretParentInfo.isDirectory() || (process.platform !== 'win32' &&
      ((secretParentInfo.mode & 0o077) !== 0 || secretParentInfo.uid !== process.getuid?.()))) {
    throw new Error('Secret output directory must be private and owned by the invoking account (mode 0700)');
  }
  const [api, mqtt] = await Promise.all([privateFile(apiPath), privateFile(mqttPath)]);
  if (parse(api.text).DONGXIN_PILOT_JSON_MODE !== 'acknowledge-local-json-limits' ||
      parse(mqtt.text).MQTT_BROKER_MODE !== 'production') {
    throw new Error('This tool only supports the existing production JSON pilot');
  }
  const httpCredentials = readCredentials(api.text, 'DEVICE_AUTH_BACKEND', 'DEVICE_HTTP_CREDENTIALS');
  const mqttCredentials = readCredentials(mqtt.text, 'MQTT_DEVICE_AUTH_BACKEND', 'MQTT_DEVICE_CREDENTIALS');
  if (!Object.hasOwn(httpCredentials, LIVE_PILOT_ID) || !Object.hasOwn(mqttCredentials, LIVE_PILOT_ID)) {
    throw new Error('Live pilot identity is missing; review configuration before provisioning');
  }
  if (Object.hasOwn(httpCredentials, SIMULATOR_ID) || Object.hasOwn(mqttCredentials, SIMULATOR_ID)) {
    throw new Error('Simulator identity already exists; do not rotate it implicitly');
  }
  if (Object.keys(httpCredentials).length >= PILOT_LIMIT || Object.keys(mqttCredentials).length >= PILOT_LIMIT) {
    throw new Error(`JSON pilot credential limit is ${PILOT_LIMIT} devices`);
  }
  const plan = { deviceId: SIMULATOR_ID, existingHttpDevices: Object.keys(httpCredentials).length,
    existingMqttDevices: Object.keys(mqttCredentials).length, applied: false };
  if (!apply) return plan;

  const existingSecrets = new Set([...Object.values(httpCredentials), ...Object.values(mqttCredentials)]);
  let httpSecret;
  let mqttSecret;
  do { httpSecret = randomBytes(32).toString('hex'); } while (existingSecrets.has(httpSecret));
  do { mqttSecret = randomBytes(32).toString('hex'); } while (mqttSecret === httpSecret || existingSecrets.has(mqttSecret));
  const newApi = withCredentials(api.text, 'DEVICE_HTTP_CREDENTIALS', { ...httpCredentials, [SIMULATOR_ID]: httpSecret });
  const newMqtt = withCredentials(mqtt.text, 'MQTT_DEVICE_CREDENTIALS', { ...mqttCredentials, [SIMULATOR_ID]: mqttSecret });
  const stamp = `${new Date().toISOString().replace(/[:.]/g, '')}-${randomBytes(4).toString('hex')}`;
  const apiStage = join(dirname(apiPath), `.api-cloud-sim-${stamp}`);
  const mqttStage = join(dirname(mqttPath), `.mqtt-cloud-sim-${stamp}`);
  const apiRollback = join(dirname(apiPath), `.api-cloud-sim-rollback-${stamp}`);
  const apiBackup = join(backupDir, `api-before-cloud-sim-${stamp}.env`);
  const mqttBackup = join(backupDir, `mqtt-before-cloud-sim-${stamp}.env`);
  let secretWritten = false;
  let apiSwitched = false;
  let mqttSwitched = false;
  let rollbackFailed = false;
  try {
    await mkdir(backupDir, { recursive: true, mode: 0o700 });
    const backupInfo = await lstat(backupDir);
    if (!backupInfo.isDirectory() || (process.platform !== 'win32' &&
        ((backupInfo.mode & 0o077) !== 0 || backupInfo.uid !== process.getuid?.()))) {
      throw new Error('Backup directory must be private and owned by the invoking account (mode 0700)');
    }
    await writePrivate(apiStage, newApi, api);
    await writePrivate(mqttStage, newMqtt, mqtt);
    await writePrivate(apiRollback, api.text, api);
    await writePrivate(apiBackup, api.text);
    await writePrivate(mqttBackup, mqtt.text);
    await writePrivate(secretOut, `${JSON.stringify({ deviceId: SIMULATOR_ID, model: SIMULATOR_MODEL, httpSecret, mqttSecret })}\n`);
    secretWritten = true;
    await rename(apiStage, apiPath);
    apiSwitched = true;
    await rename(mqttStage, mqttPath);
    mqttSwitched = true;
    return { ...plan, applied: true, apiBackup, mqttBackup, secretOut };
  } catch (error) {
    if (apiSwitched && !mqttSwitched) {
      try { await rename(apiRollback, apiPath); }
      catch { rollbackFailed = true; }
    }
    if (secretWritten && !mqttSwitched && !rollbackFailed) await unlink(secretOut).catch(() => {});
    if (rollbackFailed) throw new Error(`Partial update: restore API configuration from ${apiBackup} before restarting services`, { cause: error });
    throw error;
  } finally {
    await Promise.all([apiStage, mqttStage, apiRollback].map((path) => unlink(path).catch(() => {})));
  }
}

async function main(args) {
  if (args.length < 2 || args.length > 3 || args[0] !== '--secret-out' ||
      !isAbsolute(args[1]) || (args.length === 3 && args[2] !== '--apply')) {
    throw new Error('Usage: provision-cloud-simulator.mjs --secret-out /root/private.json [--apply]');
  }
  const apply = args[2] === '--apply';
  if (apply && process.getuid?.() !== 0) throw new Error('Apply requires root');
  const result = await provisionCloudSimulator({
    apiPath: '/etc/dongxin/api.env', mqttPath: '/etc/dongxin/mqtt.env',
    backupDir: '/var/backups/dongxin', secretOut: args[1], apply,
  });
  console.log(apply
    ? `Provisioned ${result.deviceId}; configuration backups created. Restart API and MQTT only after review. Private credentials were not printed.`
    : `Dry run: would add ${result.deviceId} to ${result.existingHttpDevices} HTTP and ${result.existingMqttDevices} MQTT pilot identities; no files changed.`);
}

if (process.argv[1] && await realpath(fileURLToPath(import.meta.url)) === await realpath(process.argv[1])) {
  await main(process.argv.slice(2));
}
