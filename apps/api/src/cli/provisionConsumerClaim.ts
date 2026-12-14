import { createPostgresPool } from '../runtime/postgres.js';
import { assertMigrationsApplied, loadMigrations } from '../runtime/migrations.js';
import { getDeviceProfile } from '../repositories/system.repository.js';
import { provisionConsumerClaimCode, setConsumerPool } from '../repositories/consumer.repository.js';

const deviceId = process.argv[2];
if (!deviceId || !/^[A-Za-z0-9_-]{1,128}$/.test(deviceId)) {
  throw new Error('Usage: npm run db:consumer-claim -- <device-id>');
}
const device = await getDeviceProfile(deviceId);
if (!device || device.protocol === 'SIMULATOR') throw new Error('Claim codes require a registered physical device');

const pool = createPostgresPool();
try {
  await assertMigrationsApplied(pool, await loadMigrations());
  setConsumerPool(pool);
  const claimCode = await provisionConsumerClaimCode(deviceId);
  process.stdout.write(`Device ${deviceId} claim code (show once, do not log or commit): ${claimCode}\n`);
} finally {
  setConsumerPool(null);
  await pool.end();
}
