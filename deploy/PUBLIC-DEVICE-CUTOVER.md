# Public operations and device cutover

The current ECS deployment is a **single-device pilot**, not a 100,000-device
production service. Until the steps below are complete, keep Nginx, the API and
MQTT on their existing loopback listeners. The local SSH tunnel is only for
staff preview; it cannot be used by a bath-heater on a home Wi-Fi network.

## Separate entry points

| Entry | Network policy | Application policy |
| --- | --- | --- |
| `ops.zjdongxin.net:443` | Require a client certificate issued to an authorized operations computer by the dedicated operations client CA | Administrator login is still mandatory |
| `api.zjdongxin.net:443` | Reachable from home networks | Proxy `/api/device/v1/` with unique device HTTP credentials; forward gated `/api/consumer/v1/` only when separately activated |
| `api.zjdongxin.net:8883` | Reachable from home networks | MQTTS with unique device credentials and topic ACL |

The Nginx template also forwards the bounded `/api/consumer/v1/` surface on
`api.zjdongxin.net:443`. That route is present for a later mini-program phase:
with `CONSUMER_API_ENABLED=false`, the API must return 404. Keep
`/api/consumer/v1/auth/dev` denied by Nginx in every public configuration.
Publishing the route does not authorize consumer login or device claiming.

Do not restrict the ECS security-group TCP 443 rule to an office IP: both
virtual hosts use that port. Nginx must require a valid client certificate on
the `ops` virtual host only; `api` does not request an operations certificate.
The authorized computer may change public IP without changing this gate.
Never expose 1883, 3077, 5432 or 8080 publicly.

## Prerequisites and order

1. Confirm ICP filing and obtain valid, renewable certificates for both names.
   DNS records alone do not make the device or operations services reachable.
2. Issue a dedicated operations client CA and a client-authentication
   certificate for the authorized Windows user. Keep both the CA and client
   private keys non-exportable in that user's certificate store, never on the
   ECS. The current CA has no exportable backup: if the Windows certificate
   store is lost, issue a new CA and replace its public certificate on the ECS
   through the console. Install only the CA public certificate on the ECS.
   Check the server certificates' SANs, the client certificate's
   issuer and expiry, and private-key permissions. Back up the active Nginx
   config before replacement.
3. If an existing IP allowlist is active, first stage client verification as
   `optional` while retaining that allowlist. Confirm Nginx reports
   `$ssl_client_verify=SUCCESS` for a request presenting the client certificate;
   HTTP 200 alone does not prove certificate verification in this stage. Then
   require client verification and remove the IP allowlist in one validated
   config change. Run `nginx -t` before reloading. Verify that the authorized
   Windows user reaches the login page and can log in, while a request without
   the certificate is rejected. The device hostname must not serve the
   operations UI. Only then open TCP 443 in the ECS security group, if it is
   not already open for the device API.
4. Replace the 30-day loopback MQTT certificate with the trusted device
   certificate. Keep a copy of the old certificate and configuration for
   rollback. Bind the Broker to the public interface only after TLS and
   per-device credentials have been tested; open only TCP 8883. Verify the API
   gateway reconnects and unknown/wrong device credentials are rejected.
5. Provision **one** pilot C3 with its own device ID, independent MQTT and HTTP
   secrets, household Wi-Fi credentials, `https://api.zjdongxin.net` and
   `mqtts://api.zjdongxin.net:8883`. The firmware must verify the certificate
   hostname and chain. Do not reuse the current board-type development IDs or
   shared LAN secrets. Test telemetry and audio with loads disconnected before
   any attended control test.
6. Only after the one-device path is measured should production provisioning,
   storage migration, queue capacity, monitoring and recovery be sized. The
   current JSON pilot limit is 20 devices and is not a 100,000-device rollout.

## Separate consumer activation

The device cutover above and the household service are independent gates. A
compatible API release can be activated first with `CONSUMER_API_ENABLED=false`;
verify existing operations/device traffic and the consumer-login 404 before
changing the database. Verify a pre-release backup with the old migration
catalog; the new verifier requires 004/005 and will reject that old backup.
Then, from the active new release, back up PostgreSQL and
apply migrations `004_consumer_households` and `005_consumer_ai_usage` using
`deploy/migrate-local-postgres.sh --apply`. Verify the migration catalog,
application-role access and a restored new backup. Do not run these DDL changes
under the API application account. Only after official WeChat AppID/AppSecret,
an independent consumer token secret, the same-ECS PostgreSQL application URL,
valid HTTPS and the mini-program's registered request domain are ready should
`CONSUMER_API_ENABLED=true` be set and the API restarted. Missing migrations
cause startup to fail; leave the feature off until resolved. Complete the
two-user/one-physical-device privacy and claim checks before requesting
mini-program approval. See [the deployment sequence](README.md#家庭服务分阶段启用).

The `storage migration` in step 6 refers to moving the existing device,
command and knowledge paths out of bounded JSON storage for a production
rollout. It does not defer the required 004/005 household-schema migration
until after consumer API activation.

The operations client certificate is independent of device authorization.
Neither a client certificate nor an administrator login grants a device access
to MQTT or the device HTTP API. Conversely, a device secret must not grant
operations access.
The operations virtual host proxies only its explicit staff API allowlist.
Legacy `/api/voice/`, `/api/devices/`, `/api/device-state` and other development
or control paths must return 404 there; a client certificate is not a
substitute for route authorization. Keep this route allowlist when regenerating
Nginx configuration.

## Single-device cutover runbook

The commands below prepare one attended hardware pilot. They do not authorize
opening a consumer service. Run them on the ECS as an administrator, keep all
secrets and backups off Git, and record results without copying secret values
into the test report. Do not reflash the sample until server checks pass.

1. Confirm `ops.zjdongxin.net` and `api.zjdongxin.net` both resolve publicly to
   `121.41.198.198`, and record the approved ICP filing. Verify the operations
   computer has its valid client-authentication certificate installed for its
   Windows user; its current public IPv4 is not an operations access rule.
   Install renewable, publicly trusted server certificates for both names in
   the Certbot lineages
   `/etc/letsencrypt/live/{ops,api}.zjdongxin.net/`, which Nginx reads
   directly. Check hostname and at least 30 days of
   remaining validity with `openssl x509 -checkhost HOST -noout -in CERT` and
   `openssl x509 -checkend 2592000 -noout -in CERT`. Compare certificate and
   key public-key hashes. Keep keys readable only by required service
   accounts. DNS and ICP filing alone do not provide TLS.
2. Render a **candidate**, not an active Nginx configuration:

   ```bash
   node /opt/dongxin/current/deploy/render-public-nginx.mjs \
     --output /root/dongxin-public-candidate.conf
   ```

   The rendered `ops` virtual host must contain
   `ssl_client_certificate /etc/nginx/dongxin-ops-client-ca.pem`,
   `ssl_verify_client on` and `ssl_verify_depth 1`; it must not contain an
   office IP allowlist. Confirm the CA public certificate exists at that path
   before installing the candidate. Back up
   `/etc/nginx/conf.d/dongxin.conf`, `/etc/dongxin/api.env` and
   `/etc/dongxin/mqtt.env` privately. While the original loopback services
   still work, provision the sample once:

   ```bash
   sudo /opt/dongxin/node/bin/node \
     /opt/dongxin/current/deploy/provision-public-pilot.mjs \
     --device-id DX-PILOT-001 --model DX-AI-BATH-C3-LICHUANG-AUDIO \
     --secret-out /root/dongxin-pilot-001-private.json
   ```

   This replaces only the two pilot placeholder identities. It also sets
   `OPS_CORS_ORIGINS=https://ops.zjdongxin.net`,
   `VOICE_TASK_TIMEOUT_MS=35000` and `AI_STAGE_TIMEOUT_MS=25000` in the API
   environment. The 35-second deadline covers the whole ASR/LLM/TTS turn;
   each individual provider stage is limited to 25 seconds. It does not
   restart services or print secrets. Restart `dongxin-api`, install the
   candidate Nginx file, run `nginx -t`, then reload Nginx. If the syntax
   test fails, restore the previous file before any reload. Check TLS and
   the device host locally first:

   ```bash
   curl --silent --show-error --output /dev/null --write-out '%{http_code}\n' \
     --resolve api.zjdongxin.net:443:127.0.0.1 \
     'https://api.zjdongxin.net/api/device/v1/config?deviceId=DX-PILOT-001'
   ```

   The unauthenticated probe must return HTTP 401. Test the certificate separately with
   `curl -I --resolve api.zjdongxin.net:443:127.0.0.1
   https://api.zjdongxin.net/` and confirm HTTP 404. Then allow inbound TCP
   443 in the ECS security group if it is not already open. Test HTTPS login
   with the authorized Windows certificate, rejection without a certificate
   (including from the same computer), and that the device hostname never
   serves the operations UI. Do not close shared port 443 while a live device
   API uses it. Port 443 must remain reachable by home Wi-Fi devices, so its
   security-group rule cannot be restricted to the operations computer.
3. The loopback MQTT certificate is self-signed and valid for only 30 days.
   Back up `/etc/dongxin/mqtt.env`, `/etc/dongxin/api.env` and
   `/etc/dongxin/mqtt/` before replacement. Run
   `sudo bash /opt/dongxin/current/deploy/certbot-renewal-hook.sh` to copy
   the trusted `api.zjdongxin.net` certificate and key to the paths named by
   `MQTT_TLS_CERT_FILE` and `MQTT_TLS_KEY_FILE`, readable by `dongxin` only.
   The hook validates the hostname, key pair and broker TLS before it returns.
   Set `MQTT_HOST=0.0.0.0` in `mqtt.env`; retain the API gateway's
   `MQTT_URL=mqtts://127.0.0.1:8883` and
   `MQTT_TLS_SERVERNAME=api.zjdongxin.net`. Clear `MQTT_CA_FILE` in `api.env`
   so it uses the system trust store, not the obsolete self-signed pin.
   Restart `dongxin-mqtt`, then `dongxin-api`. Check `/api/health` reports
   MQTT `connected: true` and a TLS client verifies the hostname and chain
   on 8883. Do not open 8883 yet.
4. Transfer the private file created in step 2 to the firmware build computer
   over restricted SSH; do not paste it into chat, a command line, Git, an
   issue or a report. Set `DX_PILOT_WIFI_SSID` and `DX_PILOT_WIFI_PASSWORD`
   in the local shell, or set `DX_PILOT_WIFI_OPEN=1` instead of a password
   for the confirmed open `TP-LINK_3DB722` network. Then run
   `node deploy/write-device-provisioning.mjs --secret-file ABSOLUTE_PRIVATE_JSON`.
   An open Wi-Fi network uses an empty password. The helper validates Wi-Fi
   lengths, safely escapes C strings, writes the ignored
   `firmware/main/device_provisioning.h` without overwriting an existing
   one, and never prints credentials. Clear those shell variables afterward.
   Check that the header is absent from `git status` before publishing.
   Enable `CONFIG_DX_CLOUD_PILOT` for that build. Before the sample registers
   or opens MQTT, run this **non-actuating** local TLS/authentication test:

   ```bash
   sudo /opt/dongxin/node/bin/node \
     /opt/dongxin/current/deploy/verify-public-pilot.mjs \
     --secret-file /root/dongxin-pilot-001-private.json
   ```

   It checks HTTPS trust, missing/wrong/valid HTTP credentials, device-only
   routing, MQTT trust, wrong credentials and topic isolation. A valid HTTP
   credential should reach `DEVICE_NOT_FOUND` before first registration;
   this is distinct from an authentication failure. The MQTT probe does not
   publish a command, but it logs in with the sample's client ID and would
   disconnect a device already using that ID. The verifier therefore refuses
   a registered sample. Run it only before the sample connects. Verify
   independently that the operations computer can log in with its certificate
   and that a request without one is denied. Only then open
   inbound TCP 8883. Never open 1883, 3077, 5432 or 8080 publicly.
5. Flash the cloud-pilot firmware with loads disconnected. Verify Wi-Fi,
   MQTT connection, one device in the console, HTTPS voice upload, ASR/LLM/TTS
   reply download and playback. Keep heating and other loads out of the first
   network test. Enable attended load tests only after the non-actuating
   voice route and STM32 receipts are documented. A healthy `/api/health`
   response alone is not end-to-end acceptance.

## Rollback and renewal

Before each stage, retain the previous Nginx config, API/MQTT env and
certificate files under a private backup directory. If a stage fails, stop
the public test, close only a newly opened port that is not serving another
live entry, restore the matching
config and certificate copies, run `nginx -t` before reloading Nginx, and
restart the broker **before** the API gateway. Verify previous loopback health
and MQTT connection. The release switch script restarts only the API; broker
code or certificate changes require a separate broker restart. Do not restore
an old data snapshot merely to roll back a network configuration.

Certbot can invoke the bundled hook after either Dongxin lineage renews.
Install it as a root-owned executable and confirm that Certbot's renewal
configuration does not already invoke a duplicate deploy hook:

```bash
sudo install -o root -g root -m 0750 \
  /opt/dongxin/current/deploy/certbot-renewal-hook.sh \
  /etc/letsencrypt/renewal-hooks/deploy/dongxin.sh
```

The hook reloads Nginx after either certificate renews; for the `api` lineage
it also copies the new certificate into the private MQTT directory, restarts
the broker, verifies TLS and retains a rollback copy. Reinstall the hook from
the active release after changing its code. Confirm Certbot's renewal timer
with `systemctl list-timers '*certbot*'`. `certbot renew --dry-run` tests
renewal but does not normally run deploy hooks; to exercise this hook use
`certbot renew --dry-run --run-deploy-hooks` in an attended maintenance window.
The latter invokes the hook against the current installed lineage and restarts
MQTT, so it is not a no-impact check. Monitor certificate expiry after the
test. Never use the 30-day loopback certificate for public devices.

The operations **client** certificate and its CA are separate from the public
Certbot server certificates. Certbot does not renew the client certificate.
Record its expiry and renew it before expiration using the protected CA key;
verify the replacement from the authorized Windows user before removing the
old certificate. The current CA key is non-exportable and has no backup. If
only the client certificate is lost while the CA key remains available, issue
and install a replacement client certificate using that CA. If the computer
profile or CA key is lost or compromised, create a new CA and client certificate and rotate
the Nginx trust anchor via authorized SSH or the ECS console. Back up the
active config, run `nginx -t`, reload, and verify both no-certificate rejection
and administrator login. Do not make `ops` public or remove its client-certificate
requirement as a recovery shortcut. The Windows browser must use the same user
certificate store in which the client key was created; a proxy rule for
`ops.zjdongxin.net` should use direct connection.
