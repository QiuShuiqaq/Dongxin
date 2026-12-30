import assert from "node:assert/strict";
import test from "node:test";
import {
  allowedHost, allowedOrigin, isCloudFlashAction, operationsOrigins,
  provisioningSummary, validBearer, validateCloudFlashConfirmation,
} from "./agentSecurity.ts";

test("local helper accepts only its exact loopback host and trusted origins", () => {
  assert.equal(allowedHost("127.0.0.1:3066", 3066), true);
  for (const host of ["localhost:3066", "127.0.0.1:3067", "evil.example:3066", undefined]) {
    assert.equal(allowedHost(host, 3066), false);
  }
  assert.equal(allowedOrigin("https://ops.zjdongxin.net", operationsOrigins), true);
  assert.equal(allowedOrigin("https://ops.zjdongxin.net.evil.example", operationsOrigins), false);
  assert.equal(allowedOrigin(undefined, operationsOrigins), false);
});

test("pairing token requires an exact 256-bit bearer value", () => {
  const token = "ab".repeat(32);
  assert.equal(validBearer(`Bearer ${token}`, token), true);
  assert.equal(validBearer(`Bearer ${"ac".repeat(32)}`, token), false);
  assert.equal(validBearer(token, token), false);
  assert.equal(validBearer(undefined, token), false);
});

test("cloud flashing requires a cloud action and exact onsite confirmation", () => {
  assert.equal(isCloudFlashAction("CLOUD_BUILD_FLASH"), true);
  assert.equal(isCloudFlashAction("PROVISION_BUILD_FLASH"), true);
  assert.equal(isCloudFlashAction("CLOUD_DIAGNOSTIC_BUILD_FLASH"), true);
  assert.equal(isCloudFlashAction("FLASH"), false);
  const input = { confirmDeviceId: "DX-PILOT-001", confirmPort: "COM5", operatorConfirmedOnsite: true };
  assert.equal(validateCloudFlashConfirmation(input, "DX-PILOT-001", "COM5"), true);
  assert.equal(validateCloudFlashConfirmation({ ...input, confirmPort: "COM6" }, "DX-PILOT-001", "COM5"), false);
  assert.equal(validateCloudFlashConfirmation({ ...input, operatorConfirmedOnsite: false }, "DX-PILOT-001", "COM5"), false);
});

test("provisioning summary exposes identity but never secrets", () => {
  const source = '#define DX_DEVICE_ID "DX-PILOT-001"\n#define DX_DEVICE_MODEL "DX-AI-BATH-C3-LICHUANG-AUDIO"\n#define DX_MQTT_DEVICE_SECRET "private"\n';
  assert.deepEqual(provisioningSummary(source), {
    deviceId: "DX-PILOT-001", model: "DX-AI-BATH-C3-LICHUANG-AUDIO",
  });
  assert.equal(provisioningSummary('#define DX_DEVICE_ID "bad"'), null);
});
