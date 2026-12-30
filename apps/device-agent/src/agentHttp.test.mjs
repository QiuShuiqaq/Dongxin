import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

async function unusedPort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  await once(server, 'close');
  return port;
}

test('local agent rejects unpaired and non-cloud operations requests without touching serial ports', async () => {
  const port = await unusedPort();
  const child = spawn(process.execPath, ['--no-warnings', '--experimental-strip-types',
    fileURLToPath(new URL('./index.ts', import.meta.url))], {
    env: { ...process.env, DX_DEVICE_AGENT_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  try {
    const token = await new Promise((resolve, reject) => {
      let output = '';
      const timeout = setTimeout(() => reject(new Error('agent startup timed out')), 10_000);
      child.stdout.on('data', (chunk) => {
        output += chunk.toString();
        const match = output.match(/local pairing token \(enter only in operations browser\): ([0-9a-f]{64})/);
        if (match) { clearTimeout(timeout); resolve(match[1]); }
      });
      child.once('exit', (code) => { clearTimeout(timeout); reject(new Error(`agent exited: ${code}`)); });
    });
    const base = `http://127.0.0.1:${port}`;
    const origin = 'https://ops.zjdongxin.net';
    const request = (path, options = {}) => fetch(`${base}${path}`, {
      ...options,
      headers: { Origin: origin, Authorization: `Bearer ${token}`, ...options.headers },
    });
    assert.equal((await fetch(`${base}/health`)).status, 403);
    assert.equal((await request('/health', { headers: { Authorization: 'Bearer invalid' } })).status, 401);
    const preflight = await fetch(`${base}/api/jobs`, { method: 'OPTIONS', headers: {
      Origin: origin, 'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type',
      'Access-Control-Request-Private-Network': 'true',
    } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');
    assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization/);
    assert.equal((await request('/health')).status, 200);
    const config = await (await request('/api/flash/config')).json();
    assert.equal(config.controlStage, 0);
    assert.deepEqual(config.profiles, ['CLOUD_BUILD_FLASH', 'PROVISION_BUILD_FLASH', 'CLOUD_DIAGNOSTIC_BUILD_FLASH']);
    assert.equal(config.profileControlStages.CLOUD_DIAGNOSTIC_BUILD_FLASH, 2);
    assert.equal(JSON.stringify(config).includes('DX_MQTT_DEVICE_SECRET'), false);
    assert.equal((await request('/api/jobs', { method: 'POST', body: JSON.stringify({
      action: 'FLASH', boardId: 'lichuang-c3-audio', port: 'COM5',
    }) })).status, 403);
    assert.equal((await request('/api/jobs', { method: 'POST', body: JSON.stringify({
      action: 'CLOUD_BUILD_FLASH', boardId: 'esp32-c3-supermini', port: 'COM5',
    }) })).status, 400);

    const pending = httpRequest(`${base}/api/jobs`, {
      method: 'POST',
      headers: { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
    pending.on('error', () => {});
    pending.write('{');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal((await request('/api/jobs', { method: 'POST', body: '{}' })).status, 409);
    pending.destroy();
    let released = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      if ((await request('/api/jobs', { method: 'POST', body: '{}' })).status === 400) {
        released = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(released, true, 'aborted admission must release the job slot');
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await once(child, 'exit').catch(() => {});
    }
  }
});
