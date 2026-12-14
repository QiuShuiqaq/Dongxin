import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { ProactiveSettings } from '@dongxin/shared';
import { ProactiveSettingsSchema } from '@dongxin/shared';
import { ApiError } from '../http/apiError.js';

export type ConsumerRole = 'OWNER' | 'MEMBER';
export type ConsumerUser = { id: string; displayName: string; tokenVersion: number };
export type ConsumerMembership = { deviceId: string; userId: string; displayName: string; role: ConsumerRole; joinedAt: string };

let pool: Pool | null = null;
export function setConsumerPool(next: Pool | null): void { pool = next; }

function database(): Pool {
  if (!pool) throw new ApiError(503, 'CONSUMER_UNAVAILABLE', '家庭服务暂不可用');
  return pool;
}

function hash(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await database().connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function mapMembership(row: { device_id: string; user_id: string; role: ConsumerRole; joined_at: Date; display_name?: string }): ConsumerMembership {
  return { deviceId: row.device_id, userId: row.user_id, displayName: row.display_name ?? '家人',
    role: row.role, joinedAt: row.joined_at.toISOString() };
}

export async function upsertConsumerUser(identity: string): Promise<ConsumerUser> {
  const id = randomUUID();
  const result = await database().query<{ id: string; display_name: string; token_version: number; enabled: boolean }>(
    `INSERT INTO dongxin.consumer_users (id, identity_hash) VALUES ($1, $2)
     ON CONFLICT (identity_hash) DO UPDATE SET last_seen_at = now()
     RETURNING id, display_name, token_version, enabled`, [id, hash(identity)],
  );
  if (!result.rows[0].enabled) throw new ApiError(403, 'ACCOUNT_DISABLED', '当前账号暂不可使用');
  return { id: result.rows[0].id, displayName: result.rows[0].display_name, tokenVersion: result.rows[0].token_version };
}

export async function getConsumerUser(userId: string): Promise<ConsumerUser | null> {
  const result = await database().query<{ id: string; display_name: string; token_version: number }>(
    'SELECT id, display_name, token_version FROM dongxin.consumer_users WHERE id = $1 AND enabled = true', [userId],
  );
  return result.rows[0] ? { id: result.rows[0].id, displayName: result.rows[0].display_name,
    tokenVersion: result.rows[0].token_version } : null;
}

export async function reserveConsumerAiRequest(
  userId: string, deviceId: string, userDailyLimit: number, deviceDailyLimit: number,
): Promise<void> {
  await transaction(async (client) => {
    const device = await client.query(
      `INSERT INTO dongxin.consumer_ai_device_daily_usage (device_id, usage_date, requests)
       VALUES ($1, (now() AT TIME ZONE 'Asia/Shanghai')::date, 1)
       ON CONFLICT (device_id, usage_date) DO UPDATE
         SET requests = consumer_ai_device_daily_usage.requests + 1
         WHERE consumer_ai_device_daily_usage.requests < $2
       RETURNING requests`, [deviceId, deviceDailyLimit],
    );
    if (!device.rows.length) throw new ApiError(429, 'CONSUMER_AI_DEVICE_DAILY_LIMIT', '这台设备今天的文字问答次数已用完，请明天再试');
    const user = await client.query(
      `INSERT INTO dongxin.consumer_ai_daily_usage (user_id, usage_date, requests)
       VALUES ($1, (now() AT TIME ZONE 'Asia/Shanghai')::date, 1)
       ON CONFLICT (user_id, usage_date) DO UPDATE
         SET requests = consumer_ai_daily_usage.requests + 1
         WHERE consumer_ai_daily_usage.requests < $2
       RETURNING requests`, [userId, userDailyLimit],
    );
    if (!user.rows.length) throw new ApiError(429, 'CONSUMER_AI_DAILY_LIMIT', '今天的文字问答次数已用完，请明天再试');
  });
}

export async function setConsumerDisplayName(userId: string, displayName: string): Promise<ConsumerUser> {
  const result = await database().query<{ id: string; display_name: string; token_version: number }>(
    'UPDATE dongxin.consumer_users SET display_name = $2 WHERE id = $1 AND enabled = true RETURNING id, display_name, token_version',
    [userId, displayName],
  );
  if (!result.rows[0]) throw new ApiError(401, 'INVALID_CONSUMER_SESSION', '登录状态无效，请重新登录');
  return { id: result.rows[0].id, displayName: result.rows[0].display_name, tokenVersion: result.rows[0].token_version };
}

export async function listConsumerMemberships(userId: string): Promise<ConsumerMembership[]> {
  const result = await database().query<{ device_id: string; user_id: string; role: ConsumerRole; joined_at: Date }>(
    `SELECT device_id, user_id, role, joined_at FROM dongxin.consumer_memberships
     WHERE user_id = $1 ORDER BY joined_at DESC`, [userId],
  );
  return result.rows.map(mapMembership);
}

export async function getConsumerMembership(userId: string, deviceId: string): Promise<ConsumerMembership | null> {
  const result = await database().query<{ device_id: string; user_id: string; role: ConsumerRole; joined_at: Date }>(
    `SELECT device_id, user_id, role, joined_at FROM dongxin.consumer_memberships
     WHERE user_id = $1 AND device_id = $2`, [userId, deviceId],
  );
  return result.rows[0] ? mapMembership(result.rows[0]) : null;
}

export async function listConsumerDeviceMembers(deviceId: string): Promise<ConsumerMembership[]> {
  const result = await database().query<{ device_id: string; user_id: string; display_name: string; role: ConsumerRole; joined_at: Date }>(
    `SELECT m.device_id, m.user_id, u.display_name, m.role, m.joined_at
     FROM dongxin.consumer_memberships m JOIN dongxin.consumer_users u ON u.id = m.user_id
     WHERE m.device_id = $1 ORDER BY m.role DESC, m.joined_at ASC`, [deviceId],
  );
  return result.rows.map(mapMembership);
}

export async function provisionConsumerClaimCode(deviceId: string): Promise<string> {
  const code = randomBytes(18).toString('base64url');
  await transaction(async (client) => {
    const owner = await client.query('SELECT 1 FROM dongxin.consumer_memberships WHERE device_id = $1 AND role = $2', [deviceId, 'OWNER']);
    if (owner.rowCount) throw new ApiError(409, 'DEVICE_ALREADY_CLAIMED', '设备已有主人，不能重新生成认领码');
    await client.query(
      `INSERT INTO dongxin.consumer_claim_codes (device_id, code_hash) VALUES ($1, $2)
       ON CONFLICT (device_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, created_at = now(), consumed_at = NULL`,
      [deviceId, hash(code)],
    );
  });
  return code;
}

export async function resolveConsumerClaimScene(scene: string): Promise<string> {
  const result = await database().query<{ device_id: string }>(
    `SELECT device_id FROM dongxin.consumer_claim_codes
     WHERE code_hash = $1 AND consumed_at IS NULL`, [hash(scene)],
  );
  if (!result.rows[0]) throw new ApiError(403, 'INVALID_CLAIM_CODE', '认领码无效或已使用');
  return result.rows[0].device_id;
}

export function defaultConsumerProactiveSettings(): ProactiveSettings {
  return {
    enabled: true, mode: 'RELAXED', minIntervalMinutes: 10,
    quietHours: { enabled: true, start: '22:00', end: '07:00' },
    updatedAt: new Date().toISOString(),
  };
}

export async function claimConsumerDevice(userId: string, deviceId: string, claimCode: string): Promise<ConsumerMembership> {
  return transaction(async (client) => {
    const claim = await client.query<{ code_hash: Buffer; consumed_at: Date | null }>(
      'SELECT code_hash, consumed_at FROM dongxin.consumer_claim_codes WHERE device_id = $1 FOR UPDATE', [deviceId],
    );
    if (!claim.rows[0] || claim.rows[0].consumed_at || !claim.rows[0].code_hash.equals(hash(claimCode))) {
      throw new ApiError(403, 'INVALID_CLAIM_CODE', '认领码无效或已使用');
    }
    const owner = await client.query('SELECT 1 FROM dongxin.consumer_memberships WHERE device_id = $1 AND role = $2', [deviceId, 'OWNER']);
    if (owner.rowCount) throw new ApiError(409, 'DEVICE_ALREADY_CLAIMED', '设备已有主人');
    const inserted = await client.query<{ device_id: string; user_id: string; role: ConsumerRole; joined_at: Date }>(
      `INSERT INTO dongxin.consumer_memberships (device_id, user_id, role) VALUES ($1, $2, 'OWNER')
       RETURNING device_id, user_id, role, joined_at`, [deviceId, userId],
    );
    await client.query('UPDATE dongxin.consumer_claim_codes SET consumed_at = now() WHERE device_id = $1', [deviceId]);
    await client.query(
      `INSERT INTO dongxin.consumer_proactive_settings (device_id, settings) VALUES ($1, $2::jsonb)
       ON CONFLICT (device_id) DO NOTHING`, [deviceId, JSON.stringify(defaultConsumerProactiveSettings())],
    );
    return mapMembership(inserted.rows[0]);
  });
}

export async function createConsumerInvitation(ownerUserId: string, deviceId: string): Promise<{ code: string; expiresAt: string }> {
  const code = randomBytes(18).toString('base64url');
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
  await transaction(async (client) => {
    const owner = await client.query(
      `SELECT 1 FROM dongxin.consumer_memberships WHERE device_id = $1 AND user_id = $2 AND role = 'OWNER' FOR UPDATE`,
      [deviceId, ownerUserId],
    );
    if (!owner.rowCount) throw new ApiError(403, 'OWNER_REQUIRED', '只有设备主人可以邀请家人');
    const count = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM dongxin.consumer_memberships WHERE device_id = $1`, [deviceId],
    );
    if (Number(count.rows[0].count) >= 6) throw new ApiError(409, 'FAMILY_FULL', '家庭成员人数已达上限');
    await client.query(
      `INSERT INTO dongxin.consumer_invitations
       (id, device_id, issuer_user_id, code_hash, expires_at) VALUES ($1, $2, $3, $4, $5)`,
      [randomUUID(), deviceId, ownerUserId, hash(code), expiresAt],
    );
  });
  return { code, expiresAt };
}

export async function redeemConsumerInvitation(userId: string, code: string): Promise<ConsumerMembership> {
  return transaction(async (client) => {
    const invitation = await client.query<{ id: string; device_id: string; issuer_user_id: string; expires_at: Date; consumed_at: Date | null; revoked_at: Date | null }>(
      'SELECT id, device_id, issuer_user_id, expires_at, consumed_at, revoked_at FROM dongxin.consumer_invitations WHERE code_hash = $1 FOR UPDATE',
      [hash(code)],
    );
    const invite = invitation.rows[0];
    if (!invite || invite.consumed_at || invite.revoked_at || invite.expires_at.getTime() <= Date.now()) {
      throw new ApiError(403, 'INVALID_INVITATION', '邀请已过期或不可用');
    }
    if (invite.issuer_user_id === userId) throw new ApiError(409, 'ALREADY_OWNER', '主人不能使用自己的邀请');
    const owner = await client.query(
      `SELECT 1 FROM dongxin.consumer_memberships WHERE device_id = $1 AND user_id = $2 AND role = 'OWNER' FOR UPDATE`,
      [invite.device_id, invite.issuer_user_id],
    );
    if (!owner.rowCount) throw new ApiError(403, 'INVALID_INVITATION', '邀请发起人已不再拥有设备');
    const count = await client.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM dongxin.consumer_memberships WHERE device_id = $1', [invite.device_id],
    );
    if (Number(count.rows[0].count) >= 6) throw new ApiError(409, 'FAMILY_FULL', '家庭成员人数已达上限');
    const inserted = await client.query<{ device_id: string; user_id: string; role: ConsumerRole; joined_at: Date }>(
      `INSERT INTO dongxin.consumer_memberships (device_id, user_id, role) VALUES ($1, $2, 'MEMBER')
       ON CONFLICT DO NOTHING RETURNING device_id, user_id, role, joined_at`, [invite.device_id, userId],
    );
    if (!inserted.rows[0]) throw new ApiError(409, 'ALREADY_MEMBER', '你已加入该设备家庭');
    await client.query(
      'UPDATE dongxin.consumer_invitations SET consumed_at = now(), claimed_by = $2 WHERE id = $1', [invite.id, userId],
    );
    return mapMembership(inserted.rows[0]);
  });
}

export async function removeConsumerFamilyMember(ownerUserId: string, deviceId: string, memberUserId: string): Promise<void> {
  await transaction(async (client) => {
    const owner = await client.query(
      `SELECT 1 FROM dongxin.consumer_memberships WHERE device_id = $1 AND user_id = $2 AND role = 'OWNER' FOR UPDATE`,
      [deviceId, ownerUserId],
    );
    if (!owner.rowCount) throw new ApiError(403, 'OWNER_REQUIRED', '只有设备主人可以管理家人');
    const removed = await client.query(
      `DELETE FROM dongxin.consumer_memberships WHERE device_id = $1 AND user_id = $2 AND role = 'MEMBER'`,
      [deviceId, memberUserId],
    );
    if (!removed.rowCount) throw new ApiError(404, 'MEMBER_NOT_FOUND', '未找到该家庭成员');
  });
}

export async function leaveConsumerFamily(userId: string, deviceId: string): Promise<void> {
  const result = await database().query(
    `DELETE FROM dongxin.consumer_memberships WHERE device_id = $1 AND user_id = $2 AND role = 'MEMBER'`,
    [deviceId, userId],
  );
  if (!result.rowCount) throw new ApiError(403, 'OWNER_CANNOT_LEAVE', '设备主人需先移交或解绑设备');
}

export async function getConsumerDeviceProactiveSettings(deviceId: string): Promise<ProactiveSettings | null> {
  if (!pool) return null;
  const result = await pool.query<{ settings: ProactiveSettings }>(
    `SELECT p.settings FROM dongxin.consumer_proactive_settings p
     WHERE p.device_id = $1 AND EXISTS
       (SELECT 1 FROM dongxin.consumer_memberships m WHERE m.device_id = p.device_id AND m.role = 'OWNER')`,
    [deviceId],
  );
  return result.rows[0] ? ProactiveSettingsSchema.parse(result.rows[0].settings) : null;
}

export async function saveConsumerDeviceProactiveSettings(ownerUserId: string, deviceId: string, settings: ProactiveSettings): Promise<ProactiveSettings> {
  const parsed = ProactiveSettingsSchema.parse(settings);
  const result = await database().query(
    `INSERT INTO dongxin.consumer_proactive_settings (device_id, settings)
     SELECT $1, $3::jsonb WHERE EXISTS
       (SELECT 1 FROM dongxin.consumer_memberships WHERE device_id = $1 AND user_id = $2 AND role = 'OWNER')
     ON CONFLICT (device_id) DO UPDATE SET settings = EXCLUDED.settings, updated_at = now()`,
    [deviceId, ownerUserId, JSON.stringify(parsed)],
  );
  if (!result.rowCount) throw new ApiError(403, 'OWNER_REQUIRED', '只有设备主人可以修改主动沟通设置');
  return parsed;
}
