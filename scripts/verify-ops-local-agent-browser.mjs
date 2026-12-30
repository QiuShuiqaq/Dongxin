import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';

// The HTTPS page is fulfilled by Playwright; this probe never contacts the ECS or a COM port.
const origin = 'https://ops.zjdongxin.net';
let preflightSeen = false;
const observedMethods = [];
const server = createServer((request, response) => {
  observedMethods.push(request.method);
  if (request.headers.origin !== origin) {
    response.writeHead(403).end();
    return;
  }
  response.setHeader('Access-Control-Allow-Origin', origin);
  response.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type');
  response.setHeader('Access-Control-Allow-Private-Network', 'true');
  if (request.method === 'OPTIONS') {
    preflightSeen = true;
    response.writeHead(204).end();
  } else {
    if (request.headers.authorization !== 'Bearer browser-probe') {
      response.writeHead(401).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"READY"}');
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');

let browser;
try {
  const edgePath = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  browser = await chromium.launch({ headless: true,
    ...(existsSync(edgePath) ? { executablePath: edgePath } : {}) });
  const page = await browser.newPage();
  await page.route(`${origin}/local-agent-browser-probe`, (route) => route.fulfill({
    status: 200,
    contentType: 'text/html',
    body: '<!doctype html><title>Local agent browser probe</title>',
  }));
  await page.goto(`${origin}/local-agent-browser-probe`);
  const port = server.address().port;
  const result = await page.evaluate(async (localPort) => {
    try {
      const response = await fetch(`http://127.0.0.1:${localPort}/health`, {
        headers: { Authorization: 'Bearer browser-probe' },
        credentials: 'omit',
      });
      return { secure: window.isSecureContext, origin: window.location.origin,
        status: response.status, payload: await response.json() };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }, port);
  assert.deepEqual(result, { secure: true, origin, status: 200, payload: { status: 'READY' } });
  assert.ok(observedMethods.includes('GET'));
  console.log(`Edge HTTPS operations origin -> HTTP loopback fetch passed; methods: ${observedMethods.join(',')}; preflight: ${preflightSeen}.`);
} finally {
  await browser?.close();
  server.close();
}
