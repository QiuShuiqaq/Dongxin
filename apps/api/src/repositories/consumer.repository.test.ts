import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import {
  claimConsumerDevice, createConsumerInvitation, provisionConsumerClaimCode,
  redeemConsumerInvitation, setConsumerPool,
  reserveConsumerAiRequest, resolveConsumerClaimScene,
} from './consumer.repository.js';

type Membership = { device_id: string; user_id: string; role: 'OWNER' | 'MEMBER'; joined_at: Date };
type Invitation = { id: string; device_id: string; issuer_user_id: string; code_hash: Buffer;
  expires_at: Date; consumed_at: Date | null; revoked_at: Date | null };

function fakePool() {
  let claim: { code_hash: Buffer; consumed_at: Date | null } | null = null;
  const memberships: Membership[] = [];
  const invitations: Invitation[] = [];
  const calls: string[] = [];
  const query = async (sql: string, values: unknown[] = []) => {
    calls.push(sql);
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [], rowCount: 0 };
    if (sql.startsWith('SELECT 1 FROM dongxin.consumer_memberships') && sql.includes("role = 'OWNER'")) {
      return { rows: memberships.filter((item) => item.device_id === values[0] && item.user_id === values[1] && item.role === 'OWNER').map(() => ({ '?column?': 1 })),
        rowCount: memberships.filter((item) => item.device_id === values[0] && item.user_id === values[1] && item.role === 'OWNER').length };
    }
    if (sql.startsWith('SELECT 1 FROM dongxin.consumer_memberships')) {
      const matched = memberships.filter((item) => item.device_id === values[0] && item.role === values[1]);
      return { rows: matched, rowCount: matched.length };
    }
    if (sql.startsWith('INSERT INTO dongxin.consumer_claim_codes')) {
      claim = { code_hash: values[1] as Buffer, consumed_at: null };
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('SELECT device_id FROM dongxin.consumer_claim_codes')) {
      const valid = claim && !claim.consumed_at && claim.code_hash.equals(values[0] as Buffer);
      return { rows: valid ? [{ device_id: 'DX-001' }] : [], rowCount: valid ? 1 : 0 };
    }
    if (sql.startsWith('SELECT code_hash, consumed_at')) return { rows: claim ? [claim] : [], rowCount: claim ? 1 : 0 };
    if (sql.startsWith('INSERT INTO dongxin.consumer_memberships')) {
      if (memberships.some((item) => item.device_id === values[0] && item.user_id === values[1])) return { rows: [], rowCount: 0 };
      const member = { device_id: values[0] as string, user_id: values[1] as string,
        role: sql.includes("'OWNER'") ? 'OWNER' as const : 'MEMBER' as const, joined_at: new Date() };
      memberships.push(member);
      return { rows: [member], rowCount: 1 };
    }
    if (sql.startsWith('UPDATE dongxin.consumer_claim_codes')) {
      if (claim) claim.consumed_at = new Date();
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO dongxin.consumer_proactive_settings')) return { rows: [], rowCount: 1 };
    if (sql.startsWith('SELECT count(*)::text')) {
      return { rows: [{ count: String(memberships.filter((item) => item.device_id === values[0]).length) }], rowCount: 1 };
    }
    if (sql.startsWith('INSERT INTO dongxin.consumer_invitations')) {
      invitations.push({ id: values[0] as string, device_id: values[1] as string, issuer_user_id: values[2] as string,
        code_hash: values[3] as Buffer, expires_at: new Date(values[4] as string), consumed_at: null, revoked_at: null });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith('SELECT id, device_id, issuer_user_id')) {
      const found = invitations.find((item) => item.code_hash.equals(values[0] as Buffer));
      return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
    }
    if (sql.startsWith('UPDATE dongxin.consumer_invitations')) {
      const found = invitations.find((item) => item.id === values[0]);
      if (found) found.consumed_at = new Date();
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  };
  const client = { query, release: () => undefined };
  return { pool: { connect: async () => client, query } as unknown as Pool, memberships, invitations, calls };
}

test('physical claim is one-time and family invitation is single-use', async () => {
  const fixture = fakePool();
  setConsumerPool(fixture.pool);
  try {
    const owner = '4ef8b841-9c55-481f-90da-1e3e9e34e107';
    const family = '622a9ce5-aa9b-49e6-9493-ec023ef795a2';
    const code = await provisionConsumerClaimCode('DX-001');
    assert.match(code, /^[A-Za-z0-9_-]{24}$/);
    assert.equal(await resolveConsumerClaimScene(code), 'DX-001');
    await assert.rejects(claimConsumerDevice(owner, 'DX-001', 'invalid-code'), /认领码无效/);
    const claimed = await claimConsumerDevice(owner, 'DX-001', code);
    assert.equal(claimed.role, 'OWNER');
    await assert.rejects(resolveConsumerClaimScene(code), /认领码无效/);
    await assert.rejects(claimConsumerDevice(family, 'DX-001', code), /认领码无效/);
    const invite = await createConsumerInvitation(owner, 'DX-001');
    assert.ok(invite.code.length >= 20);
    const membership = await redeemConsumerInvitation(family, invite.code);
    assert.equal(membership.role, 'MEMBER');
    await assert.rejects(redeemConsumerInvitation('2f595c94-b013-430c-97da-4ebca7e62c35', invite.code), /邀请已过期或不可用/);
    const expired = await createConsumerInvitation(owner, 'DX-001');
    fixture.invitations[1].expires_at = new Date(Date.now() - 1);
    await assert.rejects(redeemConsumerInvitation('2f595c94-b013-430c-97da-4ebca7e62c35', expired.code), /邀请已过期或不可用/);
    assert.equal(fixture.memberships.length, 2);
    assert.equal(fixture.invitations[0].consumed_at instanceof Date, true);
    assert.ok(fixture.calls.includes('ROLLBACK'));
  } finally { setConsumerPool(null); }
});

test('daily user and device AI limits roll back together and reset on the next China-local date', async () => {
  const userUsage = new Map<string, number>();
  const deviceUsage = new Map<string, number>();
  let day = '2026-11-23';
  const sqlSeen: string[] = [];
  const pool = { connect: async () => {
    const pendingUser = new Map(userUsage);
    const pendingDevice = new Map(deviceUsage);
    return { query: async (sql: string, values: [string, number] = [] as unknown as [string, number]) => {
      sqlSeen.push(sql);
      if (sql === 'BEGIN' || sql === 'ROLLBACK') return { rows: [] };
      if (sql === 'COMMIT') {
        userUsage.clear();
        deviceUsage.clear();
        for (const [key, count] of pendingUser) userUsage.set(key, count);
        for (const [key, count] of pendingDevice) deviceUsage.set(key, count);
        return { rows: [] };
      }
      const target = sql.includes('consumer_ai_device_daily_usage') ? pendingDevice : pendingUser;
      const key = `${values[0]}:${day}`;
      const current = target.get(key) ?? 0;
      if (current >= values[1]) return { rows: [] };
      target.set(key, current + 1);
      return { rows: [{ requests: current + 1 }] };
    }, release: () => undefined };
  } } as unknown as Pool;
  setConsumerPool(pool);
  try {
    await reserveConsumerAiRequest('user-a', 'DX-001', 1, 2);
    await assert.rejects(reserveConsumerAiRequest('user-a', 'DX-001', 1, 2),
      (error: { code?: string }) => error.code === 'CONSUMER_AI_DAILY_LIMIT');
    assert.equal(deviceUsage.get('DX-001:2026-11-23'), 1);
    await reserveConsumerAiRequest('user-b', 'DX-001', 1, 2);
    await assert.rejects(reserveConsumerAiRequest('user-c', 'DX-001', 1, 2),
      (error: { code?: string }) => error.code === 'CONSUMER_AI_DEVICE_DAILY_LIMIT');
    assert.equal(userUsage.has('user-c:2026-11-23'), false);
    assert.equal(deviceUsage.get('DX-001:2026-11-23'), 2);
    day = '2026-11-24';
    await reserveConsumerAiRequest('user-a', 'DX-001', 1, 2);
    assert.equal(deviceUsage.get('DX-001:2026-11-24'), 1);
    assert.ok(sqlSeen.includes('ROLLBACK'));
    assert.equal(sqlSeen.filter((sql) => sql === 'COMMIT').length, 3);
    assert.ok(sqlSeen.some((sql) => /ON CONFLICT \(user_id, usage_date\) DO UPDATE/.test(sql)));
    assert.ok(sqlSeen.some((sql) => /consumer_ai_device_daily_usage\.requests < \$2/.test(sql)));
    assert.ok(sqlSeen.some((sql) => /Asia\/Shanghai/.test(sql)));
  } finally { setConsumerPool(null); }
});
