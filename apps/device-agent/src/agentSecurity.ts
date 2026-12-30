import { timingSafeEqual } from "node:crypto";

export const operationsOrigins = new Set([
  "https://ops.zjdongxin.net",
  "http://127.0.0.1:3020",
  "http://localhost:3020",
  "http://127.0.0.1:8080",
]);

export function allowedHost(value: string | undefined, port: number): boolean {
  return value === `127.0.0.1:${port}`;
}

export function allowedOrigin(value: string | undefined, origins: ReadonlySet<string>): value is string {
  return typeof value === "string" && origins.has(value);
}

export function validBearer(value: string | undefined, token: string): boolean {
  if (!value?.startsWith("Bearer ")) return false;
  const candidate = value.slice(7);
  if (!/^[0-9a-f]{64}$/.test(candidate)) return false;
  return timingSafeEqual(Buffer.from(candidate, "hex"), Buffer.from(token, "hex"));
}

export type CloudFlashAction = "CLOUD_BUILD_FLASH" | "PROVISION_BUILD_FLASH" | "CLOUD_DIAGNOSTIC_BUILD_FLASH";

export function isCloudFlashAction(value: unknown): value is CloudFlashAction {
  return value === "CLOUD_BUILD_FLASH" || value === "PROVISION_BUILD_FLASH"
    || value === "CLOUD_DIAGNOSTIC_BUILD_FLASH";
}

export function validateCloudFlashConfirmation(input: Record<string, unknown>, deviceId: string, port: string): boolean {
  return input.confirmDeviceId === deviceId
    && input.confirmPort === port
    && input.operatorConfirmedOnsite === true;
}

export function provisioningSummary(source: string): { deviceId: string; model: string } | null {
  const readDefine = (name: string) => source.match(new RegExp(`^\\s*#define\\s+${name}\\s+"([^"\\r\\n]*)"\\s*$`, "m"))?.[1];
  const deviceId = readDefine("DX_DEVICE_ID");
  const model = readDefine("DX_DEVICE_MODEL");
  if (!deviceId || !/^[A-Za-z0-9][A-Za-z0-9_-]{5,63}$/.test(deviceId) || !model) return null;
  return { deviceId, model };
}
