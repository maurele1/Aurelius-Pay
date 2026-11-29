import pg from 'pg';
import { describe, expect, inject, it } from 'vitest';
import { loadConfig } from '../../../services/api/src/config.js';
import { seedPlaceholderPricing } from '../../../services/api/src/database/migrate.js';
import { PricingService } from '../../../services/api/src/payments/pricing.service.js';
import {
  type NotificationConnector,
  SimulatedNotificationConnector,
} from '../../../services/workers/src/notification.connector.js';
import { processOutboxBatch } from '../../../services/workers/src/outbox-worker.js';
import { LINK_KEY, PEPPER, signUpActive, useApi } from './harness.js';
import { balanceOf, fund, pay } from './payments-harness.js';

const { ctx, http } = useApi();
const silent = { info: () => undefined, warn: () => undefined };

function appPool() {
  return new pg.Pool({
    connectionString: inject('databaseUrl'),
    options: '-c role=aurelius_app',
    max: 2,
  });
}

describe('outbox notifications (SIMULATION)', () => {
  it('a completed payment publishes one event per party, with identifiers only', async () => {
    const payer = await signUpActive(http);
    const payee = await signUpActive(http);
    await fund(ctx.owner, payer.accountId!, 10_000n);
    const { orderId, res } = await pay(http, payer, payee, '1000');
    expect(res.status).toBe(201);
    const { rows } = await ctx.owner.query<{ topic: string; payload: Record<string, string> }>(
      'SELECT topic, payload FROM app.outbox_events WHERE aggregate_id = $1 ORDER BY topic',
      [orderId],
    );
    expect(rows.map((r) => r.topic)).toEqual(['payment.received', 'payment.sent']);
    for (const r of rows) expect(Object.keys(r.payload).sort()).toEqual(['order_id', 'user_id']);

    const pool = appPool();
    try {
      const connector = new SimulatedNotificationConnector('test', silent);
      // Other test files share the outbox; drain until both of this order's events are delivered.
      for (
        let i = 0;
        i < 20 && connector.delivered.filter((e) => e.aggregateId === orderId).length < 2;
        i++
      ) {
        await processOutboxBatch(pool, connector, silent);
      }
      expect(connector.delivered.filter((e) => e.aggregateId === orderId)).toHaveLength(2);
      const left = await ctx.owner.query(
        'SELECT count(*)::int AS n FROM app.outbox_events WHERE aggregate_id = $1 AND processed_at IS NULL',
        [orderId],
      );
      expect(left.rows[0].n).toBe(0);
    } finally {
      await pool.end();
    }
  });

  it('a failed delivery is retried later and never touches the payment', async () => {
    const payer = await signUpActive(http);
    const payee = await signUpActive(http);
    await fund(ctx.owner, payer.accountId!, 10_000n);
    const { orderId } = await pay(http, payer, payee, '1000');
    const before = await balanceOf(http, payer);

    const failing: NotificationConnector = {
      simulation: true,
      send: () => Promise.reject(new TypeError('provider down')),
    };
    const pool = appPool();
    try {
      for (let i = 0; i < 20; i++) {
        await processOutboxBatch(pool, failing, silent);
        const pending = await ctx.owner.query(
          'SELECT count(*)::int AS n FROM app.outbox_events WHERE aggregate_id = $1 AND attempts = 0',
          [orderId],
        );
        if (pending.rows[0].n === 0) break;
      }
    } finally {
      await pool.end();
    }
    const { rows } = await ctx.owner.query(
      `SELECT attempts, last_error, processed_at, available_at > now() AS later
         FROM app.outbox_events WHERE aggregate_id = $1`,
      [orderId],
    );
    for (const r of rows) {
      expect(r).toMatchObject({
        attempts: 1,
        last_error: 'TypeError',
        processed_at: null,
        later: true,
      });
    }
    const order = await ctx.owner.query('SELECT status FROM app.payment_orders WHERE id = $1', [
      orderId,
    ]);
    expect(order.rows[0].status).toBe('COMPLETED');
    expect(await balanceOf(http, payer)).toEqual(before);
  });
});

describe('simulation guards', () => {
  it('pricing refuses to start in production while fictional rules are active', async () => {
    const pool = appPool();
    try {
      const config = loadConfig({
        APP_ENV: 'production',
        PORT: '1',
        DATABASE_URL: inject('databaseUrl'),
        PIN_PEPPER: PEPPER,
        PAYMENT_LINK_KEY: LINK_KEY,
        WEBAUTHN_RP_ID: 'example.invalid',
        WEBAUTHN_ORIGINS: 'https://example.invalid',
      });
      await expect(new PricingService(pool, config).onModuleInit()).rejects.toThrow(
        /refusing to start in production/,
      );
      // And even if it ran, fictional rules are never used to price a production payment.
      await expect(
        new PricingService(pool, config).resolve({
          operationType: 'INTERNAL_TRANSFER',
          country: 'CM',
          currency: 'XAF',
          principalMinor: 1000n,
        }),
      ).rejects.toMatchObject({ code: 'PRICING_NOT_CONFIGURED' });
      // Outside production fictional rules are allowed (quotes then say simulation: true).
      await new PricingService(pool, { ...config, appEnv: 'test' }).onModuleInit();
    } finally {
      await pool.end();
    }
  });

  it('the placeholder pricing seed refuses to run in production', async () => {
    const client = await ctx.owner.connect();
    try {
      await expect(seedPlaceholderPricing(client, 'production')).rejects.toThrow(
        /never be loaded in production/,
      );
    } finally {
      client.release();
    }
  });

  it('quotes and orders are flagged as simulation while pricing is fictional', async () => {
    const payer = await signUpActive(http);
    const payee = await signUpActive(http);
    await fund(ctx.owner, payer.accountId!, 10_000n);
    const { quote, res } = await pay(http, payer, payee, '1000');
    expect(quote.simulation).toBe(true);
    expect(res.body.simulation).toBe(true);
  });
});
