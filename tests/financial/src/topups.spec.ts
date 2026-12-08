import { beforeAll, describe, expect, it } from 'vitest';
import { bearer, signUpActive, useApi } from '../../e2e/src/harness.js';
import { decide, opsRequest, seedStaff, type StaffUser } from '../../e2e/src/ops-harness.js';
import { balanceOf } from '../../e2e/src/payments-harness.js';
import {
  notify,
  setMethod,
  startedTopup,
  topupQuote,
  topupStart,
} from '../../e2e/src/topups-harness.js';

/**
 * Top-up by mobile money (ADR-0029, diaspora plan step 2): only the provider's verified notice
 * credits the account, once, on the ledger; limits are consumed under the account's lock; the
 * database refuses a credited top-up without its posting. Own database: it opens methods.
 */
const { ctx, http } = useApi({}, { ownDatabase: true });
let fraud: StaffUser;
let finance: StaffUser;

beforeAll(async () => {
  [fraud, finance] = await Promise.all([
    seedStaff(http, ctx.owner, ['FRAUD']),
    seedStaff(http, ctx.owner, ['FINANCE']),
  ]);
  await setMethod(ctx.owner, 'MTN_MOMO', true);
  await setMethod(ctx.owner, 'ORANGE_MONEY', true);
});

async function verifyLedger() {
  const { rows } = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
  expect(rows).toEqual([]);
}

describe('top-up by mobile money', () => {
  it('credits nothing when started; credits once on the signed notice of success', async () => {
    const user = await signUpActive(http);
    const before = (await balanceOf(http, user)).available;
    const t = await startedTopup(http, user, '10000');
    expect(t).toMatchObject({ status: 'PENDING', credited: false, total_minor: '10000' });
    expect((await balanceOf(http, user)).available).toBe(before);

    // A forged notice (wrong key) is refused and changes nothing.
    await notify(http, t, {}, Buffer.alloc(32, 99)).expect(401);

    const first = await notify(http, t, { notice_id: 'N-once-1' }).expect(200);
    expect(first.body).toMatchObject({ outcome: 'CREDITED', replayed: false });
    // The same notice again is answered as before; a second success notice never credits twice.
    const again = await notify(http, t, { notice_id: 'N-once-1' }).expect(200);
    expect(again.body).toMatchObject({ outcome: 'CREDITED', replayed: true });
    const other = await notify(http, t, { notice_id: 'N-once-2' }).expect(200);
    expect(other.body.outcome).toBe('MISMATCH');
    expect(BigInt((await balanceOf(http, user)).available) - BigInt(before)).toBe(10000n);

    const got = await http()
      .get(`/v1/wallet-topups/${t.wallet_topup_id}`)
      .set(bearer(user.accessToken))
      .expect(200);
    expect(got.body).toMatchObject({ status: 'SUCCEEDED', credited: true });
    expect(got.body.payer_phone).not.toContain('670000012');
    await verifyLedger();
  });

  it('never credits a notice with another amount, currency or method, nor an unknown reference', async () => {
    const user = await signUpActive(http);
    const t = await startedTopup(http, user, '5000');
    for (const over of [
      { amount_minor: '50000' },
      { currency: 'EUR' },
      { method: 'ORANGE_MONEY' as const },
    ]) {
      const res = await notify(http, t, over).expect(200);
      expect(res.body.outcome).toBe('MISMATCH');
    }
    const unknown = await notify(http, { ...t, reference: 'TU-000000000000' }).expect(200);
    expect(unknown.body.outcome).toBe('UNMATCHED');
    // A failure is recorded; the top-up never succeeds afterwards.
    expect((await notify(http, t, { status: 'FAILED' }).expect(200)).body.outcome).toBe('FAILED');
    expect((await notify(http, t)).body.outcome).toBe('MISMATCH');
    expect((await balanceOf(http, user)).available).toBe(0n);
    const kept = await ctx.owner.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM app.funding_notices WHERE reference = $1',
      [t.reference],
    );
    expect(kept.rows[0]!.n).toBe(5);
    await verifyLedger();
  });

  it('concurrent success notices for one top-up credit it once', async () => {
    const user = await signUpActive(http);
    const t = await startedTopup(http, user, '7000');
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        notify(http, t, { notice_id: `N-race-${t.reference}-${i}` }),
      ),
    );
    const outcomes = results.map((r) => r.body.outcome).sort();
    expect(outcomes.filter((o) => o === 'CREDITED')).toHaveLength(1);
    expect((await balanceOf(http, user)).available).toBe(7000n);
    await verifyLedger();
  });

  it('consumes the daily limit under the account lock: concurrent starts never exceed it', async () => {
    const user = await signUpActive(http);
    // Placeholder limits (CM:XAF): 500 000 per top-up, 1 000 000 per day.
    const quotes = [];
    for (let i = 0; i < 3; i++) {
      quotes.push((await topupQuote(http, user, '400000').expect(201)).body.wallet_topup_id);
    }
    const starts = await Promise.all(quotes.map((id: string) => topupStart(http, user, id)));
    expect(starts.filter((r) => r.status === 200)).toHaveLength(2);
    expect(starts.filter((r) => r.status === 422).map((r) => r.body.error.code)).toEqual([
      'LIMIT_EXCEEDED',
    ]);
    expect((await topupQuote(http, user, '500001')).body.error.code).toBe('LIMIT_EXCEEDED');
  });

  it('refuses a closed method, a stopped circuit and a second start', async () => {
    const user = await signUpActive(http);
    await setMethod(ctx.owner, 'ORANGE_MONEY', false);
    const closed = await topupQuote(http, user, '1000', 'ORANGE_MONEY');
    expect(closed.status).toBe(422);
    expect(closed.body.error).toMatchObject({
      code: 'PRICING_NOT_CONFIGURED',
      details: { component: 'FUNDING_METHOD' },
    });
    await setMethod(ctx.owner, 'ORANGE_MONEY', true);

    const q = await topupQuote(http, user, '1000').expect(201);
    await topupStart(http, user, q.body.wallet_topup_id).expect(200);
    expect((await topupStart(http, user, q.body.wallet_topup_id)).status).toBe(409);

    // An emergency stop refuses new top-ups at once (ADR-0024); reopening takes two people.
    const q2 = await topupQuote(http, user, '1000').expect(201);
    await http()
      .post('/v1/ops/circuits/MOBILE_MONEY_TOPUP/stop')
      .set(bearer(fraud.accessToken))
      .send({ reason: 'Incident chez le prestataire' })
      .expect(201);
    try {
      const res = await topupStart(http, user, q2.body.wallet_topup_id);
      expect(res.status).toBe(403);
      expect(res.body.error.details).toMatchObject({
        reason: 'CIRCUIT_STOPPED',
        circuit: 'MOBILE_MONEY_TOPUP',
      });
      expect((await topupQuote(http, user, '1000')).status).toBe(403);
    } finally {
      const req = await opsRequest(http, finance, {
        kind: 'CIRCUIT_REOPEN',
        reason: 'Prestataire rétabli',
        circuit: 'MOBILE_MONEY_TOPUP',
      }).expect(201);
      await decide(http, fraud, req.body.request_id).expect(201);
    }
  });

  it('the database refuses a credited top-up without its posting, and any change to its quote', async () => {
    const user = await signUpActive(http);
    const t = await startedTopup(http, user, '3000');
    const db = await ctx.owner.connect();
    try {
      await db.query('SET ROLE aurelius_app');
      await expect(
        db.query(
          `UPDATE app.wallet_topups SET status = 'SUCCEEDED', completed_at = now(),
             journal_transaction_id = gen_random_uuid() WHERE id = $1`,
          [t.wallet_topup_id],
        ),
      ).rejects.toThrow(/TOPUP_UNPOSTED|foreign key/);
      await expect(
        db.query('UPDATE app.wallet_topups SET principal_minor = 30000 WHERE id = $1', [
          t.wallet_topup_id,
        ]),
      ).rejects.toThrow(/permission denied|TOPUP_IMMUTABLE/);
      await expect(
        db.query('DELETE FROM app.wallet_topups WHERE id = $1', [t.wallet_topup_id]),
      ).rejects.toThrow(/permission denied|TOPUP_IMMUTABLE/);
      await expect(db.query('DELETE FROM app.funding_notices')).rejects.toThrow(
        /permission denied|append/i,
      );
    } finally {
      await db.query('RESET ROLE');
      db.release();
    }
  });
});
