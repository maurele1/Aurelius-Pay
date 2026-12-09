import { beforeAll, describe, expect, it } from 'vitest';
import { bearer, signUpActive, useApi } from '../../e2e/src/harness.js';
import { decide, opsRequest, seedStaff, type StaffUser } from '../../e2e/src/ops-harness.js';
import { balanceOf } from '../../e2e/src/payments-harness.js';
import {
  inboundConfirm,
  inboundQuote,
  partnerPost,
  setMethod,
} from '../../e2e/src/topups-harness.js';

/**
 * Inbound transfers through a corridor partner (ADR-0031, diaspora plan step 4): the quote keeps
 * both currencies, only XAF is booked, the account is credited only on the partner's confirmation
 * with its proof of repatriated currency, once, within the limits. Own database: opens a method.
 */
const { ctx, http } = useApi({}, { ownDatabase: true });
let fraud: StaffUser;
let finance: StaffUser;
let support: StaffUser;

beforeAll(async () => {
  [fraud, finance, support] = await Promise.all([
    seedStaff(http, ctx.owner, ['FRAUD']),
    seedStaff(http, ctx.owner, ['FINANCE']),
    seedStaff(http, ctx.owner, ['SUPPORT']),
  ]);
  await setMethod(ctx.owner, 'CORRIDOR_PARTNER', true);
});

async function verifyLedger() {
  const { rows } = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
  expect(rows).toEqual([]);
}

describe('inbound transfer through a corridor partner', () => {
  it('checks the beneficiary, quotes in two currencies and credits only on confirmation', async () => {
    const user = await signUpActive(http);
    const number = user.accountNumber!;
    // A forged request is refused; a signature for another route never serves this one.
    await partnerPost(
      http,
      '/simulated-corridor/beneficiary-checks',
      { account_number: number },
      Buffer.alloc(32, 99),
    ).expect(401);
    const check = await partnerPost(http, '/simulated-corridor/beneficiary-checks', {
      account_number: number,
    }).expect(200);
    expect(check.body).toMatchObject({ can_receive: true, currency: 'XAF', simulation: true });
    expect(check.body.account_number_masked).not.toBe(number);

    const q = await inboundQuote(http, number).expect(200);
    expect(q.body).toMatchObject({
      status: 'QUOTED',
      credited: false,
      source: {
        currency: 'EUR',
        amount_minor: '10000',
        partner_fee_minor: '300',
        fx_rate: '655.957',
      },
      currency: 'XAF',
      received_minor: '65595',
      fee_minor: '0',
      owed_by_partner_minor: '65595',
      simulation: true,
    });
    expect((await balanceOf(http, user)).available).toBe(0n);

    const done = await inboundConfirm(http, q.body).expect(200);
    expect(done.body).toMatchObject({ status: 'CREDITED', credited: true, replayed: false });
    expect((await balanceOf(http, user)).available).toBe(65595n);
    // The same confirmation again changes nothing; another proof for it is a conflict.
    expect((await inboundConfirm(http, q.body).expect(200)).body.replayed).toBe(true);
    await inboundConfirm(http, q.body, 'OTHER-PROOF').expect(409);
    expect((await balanceOf(http, user)).available).toBe(65595n);

    // Only XAF is booked: no journal of this transfer mentions the source currency.
    const currencies = await ctx.owner.query<{ currency: string }>(
      `SELECT DISTINCT a.currency FROM ledger.journal_entries e
         JOIN ledger.journal_transactions x ON x.id = e.transaction_id
         JOIN ledger.ledger_accounts a ON a.id = e.account_id
        WHERE x.reference = $1`,
      [`inbound-transfer:${q.body.inbound_transfer_id}`],
    );
    expect(currencies.rows).toEqual([{ currency: 'XAF' }]);

    const mine = await http()
      .get('/v1/inbound-transfers')
      .set(bearer(user.accessToken))
      .expect(200);
    expect(mine.body.inbound_transfers).toHaveLength(1);
    expect(mine.body.inbound_transfers[0]).toMatchObject({
      sender_name: 'Jean-Paul M.',
      source_currency: 'EUR',
      received_minor: '65595',
    });
    const one = await http()
      .get(`/v1/inbound-transfers/${q.body.inbound_transfer_id}`)
      .set(bearer(user.accessToken))
      .expect(200);
    expect(one.body.fx_rate).toBe('655.957');
    // The history shows it as money from abroad, the sender masked, both currencies.
    const activity = await http()
      .get(`/v1/accounts/${user.accountId}/activity`)
      .set(bearer(user.accessToken))
      .expect(200);
    expect(activity.body.items[0]).toMatchObject({
      direction: 'IN',
      kind: 'INBOUND_TRANSFER',
      amount_minor: '65595',
      counterparty: { display_name: 'Jean-Paul M.', account_number_masked: null },
      inbound_transfer_id: q.body.inbound_transfer_id,
      inbound: { source_currency: 'EUR', source_amount_minor: '10000', fx_rate: '655.957' },
    });
    // Another customer never sees it.
    const other = await signUpActive(http);
    await http()
      .get(`/v1/inbound-transfers/${q.body.inbound_transfer_id}`)
      .set(bearer(other.accessToken))
      .expect(404);
    await verifyLedger();
  });

  it('the same partner identifier returns the same quote, never a second one', async () => {
    const user = await signUpActive(http);
    const id = `PT-same-${user.accountId}`;
    const a = await inboundQuote(http, user.accountNumber!, { partner_transfer_id: id }).expect(
      200,
    );
    const b = await inboundQuote(http, user.accountNumber!, { partner_transfer_id: id }).expect(
      200,
    );
    expect(b.body.inbound_transfer_id).toBe(a.body.inbound_transfer_id);
    const other = await inboundQuote(http, user.accountNumber!, {
      partner_transfer_id: id,
      receive_amount_minor: '70000',
    });
    expect(other.status).toBe(409);
    expect(other.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('concurrent confirmations credit once', async () => {
    const user = await signUpActive(http);
    const q = await inboundQuote(http, user.accountNumber!).expect(200);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => inboundConfirm(http, q.body)),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => r.body.replayed === false)).toHaveLength(1);
    expect((await balanceOf(http, user)).available).toBe(65595n);
    await verifyLedger();
  });

  it('refuses an unknown account, a same-currency transfer and amounts above the limits', async () => {
    const user = await signUpActive(http);
    const unknown = await inboundQuote(http, 'APCM0000000000000000');
    expect(unknown.body.error.code).toBe('BENEFICIARY_UNAVAILABLE');
    const same = await inboundQuote(http, user.accountNumber!, { source_currency: 'XAF' });
    expect(same.status).toBe(400);
    const big = await inboundQuote(http, user.accountNumber!, { receive_amount_minor: '500001' });
    expect(big.body.error).toMatchObject({
      code: 'LIMIT_EXCEEDED',
      details: { limit: 'PER_OPERATION' },
    });
    // Daily limit (placeholder 1 000 000), checked at confirmation under the account's lock.
    const quotes = [];
    for (let i = 0; i < 3; i++) {
      quotes.push(
        (
          await inboundQuote(http, user.accountNumber!, { receive_amount_minor: '400000' }).expect(
            200,
          )
        ).body,
      );
    }
    const confirms = await Promise.all(quotes.map((q) => inboundConfirm(http, q)));
    expect(confirms.filter((r) => r.status === 200)).toHaveLength(2);
    expect(confirms.filter((r) => r.status === 422).map((r) => r.body.error.code)).toEqual([
      'LIMIT_EXCEEDED',
    ]);
    expect((await balanceOf(http, user)).available).toBe(800000n);
    await verifyLedger();
  });

  it('stops with its circuit and with its method', async () => {
    const user = await signUpActive(http);
    const q = await inboundQuote(http, user.accountNumber!).expect(200);
    await http()
      .post('/v1/ops/circuits/INBOUND_TRANSFER/stop')
      .set(bearer(fraud.accessToken))
      .send({ reason: 'Incident chez le partenaire' })
      .expect(201);
    try {
      const res = await inboundConfirm(http, q.body);
      expect(res.status).toBe(403);
      expect(res.body.error.details).toMatchObject({
        reason: 'CIRCUIT_STOPPED',
        circuit: 'INBOUND_TRANSFER',
      });
      expect((await inboundQuote(http, user.accountNumber!)).status).toBe(403);
    } finally {
      const req = await opsRequest(http, finance, {
        kind: 'CIRCUIT_REOPEN',
        reason: 'Partenaire rétabli',
        circuit: 'INBOUND_TRANSFER',
      }).expect(201);
      await decide(http, fraud, req.body.request_id).expect(201);
    }
    await setMethod(ctx.owner, 'CORRIDOR_PARTNER', false);
    try {
      const closed = await inboundConfirm(http, q.body);
      expect(closed.body.error).toMatchObject({
        code: 'PRICING_NOT_CONFIGURED',
        details: { component: 'FUNDING_METHOD' },
      });
    } finally {
      await setMethod(ctx.owner, 'CORRIDOR_PARTNER', true);
    }
    expect((await balanceOf(http, user)).available).toBe(0n);
  });

  it('gives finance the monthly report per operation, with totals per currency pair', async () => {
    const user = await signUpActive(http);
    const q = await inboundQuote(http, user.accountNumber!, {
      source_currency: 'USD',
      source_amount_minor: '11000',
      fx_rate: '596.32',
      receive_amount_minor: '65595',
    }).expect(200);
    await inboundConfirm(http, q.body, 'BEAC-USD-1').expect(200);
    const month = new Date().toISOString().slice(0, 7);
    await http()
      .get(`/v1/ops/inbound-transfers/report?month=${month}`)
      .set(bearer(support.accessToken))
      .expect(403);
    const res = await http()
      .get(`/v1/ops/inbound-transfers/report?month=${month}`)
      .set(bearer(finance.accessToken))
      .expect(200);
    const line = res.body.operations.find(
      (o: { reference: string }) => o.reference === q.body.reference,
    );
    expect(line).toMatchObject({
      source_currency: 'USD',
      fx_proof_reference: 'BEAC-USD-1',
      sender_name: 'Jean-Paul M.',
      received_minor: '65595',
    });
    expect(line.beneficiary_account_masked).not.toBe(user.accountNumber);
    const usd = res.body.totals.find(
      (t: { source_currency: string }) => t.source_currency === 'USD',
    );
    expect(usd).toMatchObject({ currency: 'XAF', count: 1, source_amount_minor: '11000' });
  });

  it('the database refuses a credit without its posting or proof, and any change to a quote', async () => {
    const user = await signUpActive(http);
    const q = await inboundQuote(http, user.accountNumber!).expect(200);
    const id = q.body.inbound_transfer_id;
    const db = await ctx.owner.connect();
    try {
      await db.query('SET ROLE aurelius_app');
      await expect(
        db.query(
          `UPDATE app.inbound_transfers SET status = 'CREDITED', credited_at = now(),
             fx_proof_reference = 'X', journal_transaction_id = gen_random_uuid() WHERE id = $1`,
          [id],
        ),
      ).rejects.toThrow(/INBOUND_UNPOSTED|foreign key/);
      await expect(
        db.query(
          `UPDATE app.inbound_transfers SET status = 'CREDITED', credited_at = now() WHERE id = $1`,
          [id],
        ),
      ).rejects.toThrow(/check constraint|INBOUND_UNPOSTED/);
      await expect(
        db.query('UPDATE app.inbound_transfers SET principal_minor = 1 WHERE id = $1', [id]),
      ).rejects.toThrow(/permission denied|INBOUND_IMMUTABLE/);
      await expect(
        db.query('DELETE FROM app.inbound_transfers WHERE id = $1', [id]),
      ).rejects.toThrow(/permission denied|INBOUND_IMMUTABLE/);
    } finally {
      await db.query('RESET ROLE');
      db.release();
    }
  });
});
