import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import {
  BillerConfirmationHandler,
  SimulatedBillerConfirmationConnector,
  openUnconfirmedBillItems,
} from './biller-confirmation.js';
import { runCashTimeouts } from './cash-timeouts.js';
import { runGroupSchedules } from './group-schedules.js';
import { runLedgerCheck } from './ledger-check.js';
import { stdoutLog } from './log.js';
import { SimulatedNotificationConnector } from './notification.connector.js';
import { processOutboxBatch } from './outbox-worker.js';
import { purgeExpired } from './purge.js';
import { expireReviewOrders } from './review-expiry.js';

const LOCAL_DATABASE_URL = 'postgres://aurelius:aurelius_dev@localhost:5432/aurelius';

async function main(): Promise<void> {
  const appEnv = process.env['APP_ENV'] ?? 'development';
  const isLocal = appEnv === 'development' || appEnv === 'test';
  const databaseUrl = process.env['DATABASE_URL'] ?? (isLocal ? LOCAL_DATABASE_URL : undefined);
  if (!databaseUrl) throw new Error(`DATABASE_URL is required when APP_ENV=${appEnv}`);
  const role = process.env['DATABASE_ROLE'] ?? 'aurelius_app';
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error('Invalid DATABASE_ROLE');

  // Throws in production: only simulated connectors exist at this stage.
  const notifications = new SimulatedNotificationConnector(appEnv, stdoutLog);
  const pool = new pg.Pool({ connectionString: databaseUrl, options: `-c role=${role}`, max: 3 });
  const connector = new BillerConfirmationHandler(
    pool,
    new SimulatedBillerConfirmationConnector(appEnv),
    notifications,
    stdoutLog,
  );
  stdoutLog.warn('SIMULATION: notifications are recorded, never sent; billers are simulated');

  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  let nextExpiry = 0;
  let nextPurge = 0;
  while (!stopping) {
    if (Date.now() >= nextExpiry) {
      const expired = await expireReviewOrders(pool);
      if (expired > 0) stdoutLog.info('expired undecided reviews', { count: expired });
      const cash = await runCashTimeouts(pool);
      if (cash.expired > 0) stdoutLog.info('expired cash withdrawals', { count: cash.expired });
      if (cash.disputed > 0) stdoutLog.info('uncertain cash deliveries', { count: cash.disputed });
      const groups = await runGroupSchedules(pool);
      if (groups.called + groups.reminded + groups.late > 0) {
        stdoutLog.info('tontine calls and reminders', groups);
      }
      const check = await runLedgerCheck(pool);
      if (check?.status === 'FAILED')
        stdoutLog.warn('daily ledger check found discrepancies', check);
      const unconfirmed = await openUnconfirmedBillItems(pool);
      if (unconfirmed > 0) stdoutLog.warn('bills paid but not confirmed', { count: unconfirmed });
      nextExpiry = Date.now() + 60_000;
    }
    if (Date.now() >= nextPurge) {
      const purged = await purgeExpired(pool);
      if (purged > 0) stdoutLog.info('purged expired rows', { count: purged });
      nextPurge = Date.now() + 3600_000;
    }
    const n = await processOutboxBatch(pool, connector, stdoutLog);
    if (n === 0) await sleep(2000);
  }
  await pool.end();
}

main().catch((err: unknown) => {
  stdoutLog.warn('worker stopped', { error: err instanceof Error ? err.message : 'unknown' });
  process.exitCode = 1;
});
