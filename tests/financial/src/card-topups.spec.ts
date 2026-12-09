import { beforeAll, describe, expect, it } from 'vitest';
import { bearer, signUpActive, useApi } from '../../e2e/src/harness.js';
import { decide, opsRequest, seedStaff, type StaffUser } from '../../e2e/src/ops-harness.js';
import { balanceOf } from '../../e2e/src/payments-harness.js';
import {
  chargeback,
  notify,
  setMethod,
  startedTopup,
  topupQuote,
  topupStart,
} from '../../e2e/src/topups-harness.js';

/**
 * Top-up by card through the acquirer's hosted page, and chargebacks (ADR-0030, diaspora plan
 * step 3). A chargeback takes back what the customer still has, never more: a customer balance
 * never goes negative; the rest stays owed (a receivable), and the account stops topping up by card while it owes
 * part of it. Own database: it opens methods and stops a circuit.
 */
const { ctx, http } = useApi({}, { ownDatabase: true });
let fraud: StaffUser;
let finance: StaffUser;

beforeAll(async () => {
  [fraud, finance] = await Promise.all([
    seedStaff(http, ctx.owner, ['FRAUD']),
    seedStaff(http, ctx.owner, ['FINANCE']),
  ]);
  await setMethod(ctx.owner, 'CARD', true);
  await setMethod(ctx.owner, 'MTN_MOMO', true);
});

async function verifyLedger() {
  const { rows } = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
  expect(rows).toEqual([]);
}

/** A card top-up credited by the acquirer's signed notice. */
async function creditedCard(user: Awaited<ReturnType<typeof signUpActive>>, amount: string) {
  const t = await startedTopup(http, user, amount, 'CARD');
  expect((await notify(http, t).expect(200)).body.outcome).toBe('CREDITED');
  return t;
}

/** Test-only: the customer spends part of the money (a hold makes it unavailable). */
async function spend(user: Awaited<ReturnType<typeof signUpActive>>, amount: number) {
  await ctx.owner.query(
    `SELECT ledger.create_hold('test-spend:' || gen_random_uuid(), a.ledger_account_id, $2,
                               'test', 'TEST_SPEND')
       FROM app.payment_accounts a WHERE a.id = $1`,
    [user.accountId, amount],
  );
}

describe('top-up by card', () => {
  it('asks for no number, returns the acquirer page, and credits only on the signed notice', async () => {
    const user = await signUpActive(http);
    // A card never comes with a paying number, and mobile money never without one.
    const withPhone = await http()
      .post('/v1/wallet-topups')
      .set(bearer(user.accessToken))
      .set('Idempotency-Key', crypto.randomUUID())
      .send({
        payment_account_id: user.accountId,
        method: 'CARD',
        amount_minor: '1000',
        payer_phone: '+237670000012',
      });
    expect(withPhone.status).toBe(400);
    const noPhone = await http()
      .post('/v1/wallet-topups')
      .set(bearer(user.accessToken))
      .set('Idempotency-Key', crypto.randomUUID())
      .send({ payment_account_id: user.accountId, method: 'MTN_MOMO', amount_minor: '1000' });
    expect(noPhone.status).toBe(400);

    const t = await startedTopup(http, user, '20000', 'CARD');
    expect(t).toMatchObject({ status: 'PENDING', credited: false, payer_phone: null });
    expect(t.hosted_page_url).toMatch(/^https:\/\//);
    expect((await balanceOf(http, user)).available).toBe(0n);
    expect((await notify(http, t).expect(200)).body.outcome).toBe('CREDITED');
    expect((await balanceOf(http, user)).available).toBe(20000n);
    const got = await http()
      .get(`/v1/wallet-topups/${t.wallet_topup_id}`)
      .set(bearer(user.accessToken))
      .expect(200);
    expect(got.body).toMatchObject({
      status: 'SUCCEEDED',
      hosted_page_url: null,
      charged_back: false,
    });
    await verifyLedger();
  });

  it('a chargeback with the money still there takes the principal back, once', async () => {
    const user = await signUpActive(http);
    const t = await creditedCard(user, '15000');
    // A forged chargeback is refused and changes nothing.
    await chargeback(http, t, {}, Buffer.alloc(32, 99)).expect(401);
    const first = await chargeback(http, t, { chargeback_id: `CB-once-${t.reference}` }).expect(
      200,
    );
    expect(first.body).toMatchObject({
      outcome: 'APPLIED',
      recovered_minor: '15000',
      unrecovered_minor: '0',
      outstanding_minor: '0',
      replayed: false,
    });
    const again = await chargeback(http, t, { chargeback_id: `CB-once-${t.reference}` }).expect(
      200,
    );
    expect(again.body).toMatchObject({ outcome: 'APPLIED', replayed: true });
    // Same identifier, another body: refused. A second chargeback of the same top-up: never applied.
    await chargeback(http, t, {
      chargeback_id: `CB-once-${t.reference}`,
      reason_code: 'OTHER',
    }).expect(409);
    expect((await chargeback(http, t)).body.outcome).toBe('MISMATCH');
    expect((await balanceOf(http, user)).available).toBe(0n);
    // Nothing is owed: the account may still top up by card.
    await topupQuote(http, user, '1000', 'CARD').expect(201);
    await verifyLedger();
  });

  it('never makes a balance negative: what was spent stays owed and blocks card top-ups', async () => {
    const user = await signUpActive(http);
    const t = await creditedCard(user, '10000');
    await spend(user, 6000);
    const res = await chargeback(http, t).expect(200);
    expect(res.body).toMatchObject({
      outcome: 'APPLIED',
      recovered_minor: '4000',
      unrecovered_minor: '6000',
      outstanding_minor: '6000',
    });
    const balance = await balanceOf(http, user);
    expect(balance.available).toBe(0n);
    const posted = await ctx.owner.query<{ posted_minor: string }>(
      `SELECT b.posted_minor::text FROM ledger.account_balances b
         JOIN app.payment_accounts a ON a.ledger_account_id = b.account_id WHERE a.id = $1`,
      [user.accountId],
    );
    expect(BigInt(posted.rows[0]!.posted_minor)).toBe(6000n);
    // What was spent stays a receivable; losses move only by an approved adjustment.
    const due = await ctx.owner.query<{ code: string; debit: string }>(
      `SELECT a.code, sum(e.amount_minor)::text AS debit
         FROM ledger.journal_entries e JOIN ledger.journal_transactions x ON x.id = e.transaction_id
         JOIN ledger.ledger_accounts a ON a.id = e.account_id
        WHERE x.reference = $1 AND e.side = 'DEBIT' AND a.family = 'SETTLEMENT_IN_PROGRESS'
        GROUP BY a.code`,
      [`card-chargeback:${t.wallet_topup_id}`],
    );
    expect(due.rows).toEqual([
      { code: 'SETTLEMENT_IN_PROGRESS:CHARGEBACK_DUE:SIMULATED', debit: '6000' },
    ]);

    // The account owes part of a chargeback: no more card top-ups; mobile money still works.
    const blocked = await topupQuote(http, user, '1000', 'CARD');
    expect(blocked.status).toBe(422);
    expect(blocked.body.error).toMatchObject({
      code: 'ACCOUNT_RESTRICTED',
      details: { reason: 'CHARGEBACK_UNRECOVERED' },
    });
    await topupQuote(http, user, '1000', 'MTN_MOMO').expect(201);

    // The history shows the card top-up and what the chargeback took back.
    const activity = await http()
      .get(`/v1/accounts/${user.accountId}/activity`)
      .set(bearer(user.accessToken))
      .expect(200);
    const kinds = activity.body.items.map((i: { kind: string; amount_minor: string }) => [
      i.kind,
      i.amount_minor,
    ]);
    expect(kinds).toEqual([
      ['CARD_CHARGEBACK', '4000'],
      ['TOPUP', '10000'],
    ]);
    expect(activity.body.items[1]).toMatchObject({
      direction: 'IN',
      counterparty: { display_name: 'CARD', account_number_masked: null },
      wallet_topup_id: t.wallet_topup_id,
    });
    await verifyLedger();
  });

  it('a card quoted before the chargeback cannot be started after it', async () => {
    const user = await signUpActive(http);
    const t = await creditedCard(user, '5000');
    const q = await topupQuote(http, user, '1000', 'CARD').expect(201);
    await spend(user, 5000);
    await chargeback(http, t).expect(200);
    const res = await topupStart(http, user, q.body.wallet_topup_id);
    expect(res.status).toBe(422);
    expect(res.body.error.details).toMatchObject({ reason: 'CHARGEBACK_UNRECOVERED' });
  });

  it('only a credited card top-up, for its total, is charged back', async () => {
    const user = await signUpActive(http);
    const pending = await startedTopup(http, user, '3000', 'CARD');
    expect((await chargeback(http, pending)).body.outcome).toBe('MISMATCH');
    const momo = await startedTopup(http, user, '3000', 'MTN_MOMO');
    await notify(http, momo).expect(200);
    expect((await chargeback(http, momo)).body.outcome).toBe('MISMATCH');
    const card = await creditedCard(user, '3000');
    expect((await chargeback(http, card, { amount_minor: '2999' })).body.outcome).toBe('MISMATCH');
    expect((await chargeback(http, card, { currency: 'EUR' })).body.outcome).toBe('MISMATCH');
    expect((await chargeback(http, { ...card, reference: 'TU-000000000000' })).body.outcome).toBe(
      'UNMATCHED',
    );
    expect((await balanceOf(http, user)).available).toBe(6000n);
    await verifyLedger();
  });

  it('concurrent chargebacks of one top-up apply once', async () => {
    const user = await signUpActive(http);
    const t = await creditedCard(user, '8000');
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        chargeback(http, t, { chargeback_id: `CB-race-${t.reference}-${i}` }),
      ),
    );
    expect(results.filter((r) => r.body.outcome === 'APPLIED')).toHaveLength(1);
    expect((await balanceOf(http, user)).available).toBe(0n);
    await verifyLedger();
  });

  it('the card stops with its own circuit; mobile money goes on', async () => {
    const user = await signUpActive(http);
    await http()
      .post('/v1/ops/circuits/CARD_TOPUP/stop')
      .set(bearer(fraud.accessToken))
      .send({ reason: 'Incident chez l’acquéreur' })
      .expect(201);
    try {
      const res = await topupQuote(http, user, '1000', 'CARD');
      expect(res.status).toBe(403);
      expect(res.body.error.details).toMatchObject({
        reason: 'CIRCUIT_STOPPED',
        circuit: 'CARD_TOPUP',
      });
      await topupQuote(http, user, '1000', 'MTN_MOMO').expect(201);
    } finally {
      const req = await opsRequest(http, finance, {
        kind: 'CIRCUIT_REOPEN',
        reason: 'Acquéreur rétabli',
        circuit: 'CARD_TOPUP',
      }).expect(201);
      await decide(http, fraud, req.body.request_id).expect(201);
    }
  });

  it('the database refuses a chargeback without its posting, and any change to one', async () => {
    const user = await signUpActive(http);
    const t = await creditedCard(user, '2000');
    const db = await ctx.owner.connect();
    try {
      await db.query('SET ROLE aurelius_app');
      await expect(
        db.query(
          `INSERT INTO app.card_chargebacks (chargeback_id, connector, reference,
             provider_reference, currency, amount_minor, reason_code, simulation, outcome,
             wallet_topup_id, recovered_minor, unrecovered_minor, outstanding_minor,
             journal_transaction_id)
           VALUES ('CB-forged', 'SIMULATED', $2, $3, 'XAF', 2000, 'X', true, 'APPLIED', $1,
                   2000, 0, 0, gen_random_uuid())`,
          [t.wallet_topup_id, t.reference, t.provider_reference],
        ),
      ).rejects.toThrow(/CHARGEBACK_UNPOSTED|foreign key/);
      await expect(
        db.query(
          `INSERT INTO app.wallet_topups (reference, user_id, payment_account_id,
             customer_ledger_account_id, country, method, connector, currency, principal_minor,
             fee_minor, tax_total_minor, total_minor, fee_rule_id, taxes, placeholder_pricing,
             payer_phone, simulation, quote_expires_at)
           SELECT 'TU-ZZZZZZZZZZZZ', user_id, payment_account_id, customer_ledger_account_id,
                  country, 'MTN_MOMO', connector, currency, principal_minor, fee_minor,
                  tax_total_minor, total_minor, fee_rule_id, taxes, placeholder_pricing, NULL,
                  simulation, now() + interval '5 minutes'
             FROM app.wallet_topups WHERE id = $1`,
          [t.wallet_topup_id],
        ),
      ).rejects.toThrow(/payer_phone_method/);
      await chargeback(http, t).expect(200);
      await expect(db.query('DELETE FROM app.card_chargebacks')).rejects.toThrow(
        /permission denied|append/i,
      );
    } finally {
      await db.query('RESET ROLE');
      db.release();
    }
  });
});
