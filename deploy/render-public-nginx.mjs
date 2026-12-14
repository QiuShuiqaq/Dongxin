#!/usr/bin/env node
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

export function renderPublicNginx(template) {
  const operationsHost = template.split('server_name ops.zjdongxin.net;')[1]
    ?.split('server_name api.zjdongxin.net;')[0];
  if (!operationsHost || !operationsHost.includes('ssl_client_certificate /etc/nginx/dongxin-ops-client-ca.pem;') ||
      !operationsHost.includes('ssl_verify_client on;') || /(?:^|\n)\s*(?:allow|deny)\s/.test(operationsHost) ||
      template.includes('__DONGXIN_OFFICE_CIDR__')) {
    throw new Error('Operations host must require a client certificate without an IP allowlist');
  }
  return template;
}

async function main(args) {
  if (args.length !== 2 || args[0] !== '--output' || !isAbsolute(args[1])) {
    throw new Error('Usage: render-public-nginx.mjs --output /absolute/staged.conf');
  }
  const template = await readFile(new URL('./nginx-public.conf.template', import.meta.url), 'utf8');
  await writeFile(args[1], renderPublicNginx(template), { flag: 'wx', mode: 0o600 });
  console.log(`Rendered candidate Nginx configuration: ${args[1]}. Active configuration unchanged.`);
}

if (process.argv[1] && await realpath(fileURLToPath(import.meta.url)) === await realpath(process.argv[1])) {
  await main(process.argv.slice(2));
}
