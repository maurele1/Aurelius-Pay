import { describe, expect, it } from 'vitest';
import { bearer, signUpActive, useApi } from './harness.js';
import { fund, lookup, order, pay, quote } from './payments-harness.js';

const { ctx, http } = useApi();

async function pair(amount = 100_000n) {
  const payer = await signUpActive(http);
  const payee = await signUpActive(http);
  await fund(ctx.owner, payer.accountId!, amount);
  return { payer, payee };
}

describe('account activity', () => {
  it('shows payments sent and received, each side seeing only what it may', async () => {
    const { payer, payee } = await pair();
    const sent = await pay(http, payer, payee, '1000');
    expect(sent.res.status).toBe(201);
    // A draft that was never confirmed is not activity.
    await order(http, payer, (await quote(http, payer, payee, '2000')).quote_id);

    const out = await http()
      .get(`/v1/accounts/${payer.accountId}/activity`)
      .set(bearer(payer.accessToken))
      .expect(200);
    expect(out.body.items).toHaveLength(1);
    expect(out.body.items[0]).toMatchObject({
      direction: 'OUT',
      state: 'COMPLETED',
      order_id: sent.orderId,
      amount_minor: sent.quote.total_debit_minor,
      principal_minor: '1000',
      fee_minor: sent.quote.fee_minor,
      counterparty: { display_name: 'Test U.' },
      simulation: true,
    });

    const inc = await http()
      .get(`/v1/accounts/${payee.accountId}/activity`)
      .set(bearer(payee.accessToken))
      .expect(200);
    expect(inc.body.items).toHaveLength(1);
    const item = inc.body.items[0];
    expect(item).toMatchObject({
      direction: 'IN',
      state: 'COMPLETED',
      order_id: null,
      amount_minor: '1000',
      fee_minor: null,
      tax_total_minor: null,
      counterparty: { display_name: 'Test U.' },
    });
    expect(item.counterparty.account_number_masked).toMatch(/^APCM •••• \d{4}$/);
    expect(JSON.stringify(item)).not.toContain(payer.accountNumber!);
    // The payee cannot open the payer's order.
    await http()
      .get(`/v1/payment-orders/${sent.orderId}`)
      .set(bearer(payee.accessToken))
      .expect(404);
  });

  it('filters by direction and state, and pages with a cursor', async () => {
    const { payer, payee } = await pair();
    for (let i = 0; i < 3; i++) expect((await pay(http, payer, payee, '500')).res.status).toBe(201);
    await fund(ctx.owner, payee.accountId!, 10_000n);
    expect((await pay(http, payee, payer, '700')).res.status).toBe(201);

    const get = (q: string) =>
      http()
        .get(`/v1/accounts/${payer.accountId}/activity?${q}`)
        .set(bearer(payer.accessToken))
        .expect(200);
    expect(
      (await get('direction=IN')).body.items.map((i: { amount_minor: string }) => i.amount_minor),
    ).toEqual(['700']);
    expect((await get('direction=OUT')).body.items).toHaveLength(3);
    expect((await get('state=PENDING')).body.items).toHaveLength(0);
    expect(
      (await get(`from=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`)).body
        .items,
    ).toHaveLength(0);

    const first = await get('limit=3');
    expect(first.body.items).toHaveLength(3);
    expect(first.body.items[0].direction).toBe('IN'); // newest first
    const second = await get(`limit=3&cursor=${first.body.next_cursor}`);
    expect(second.body.items).toHaveLength(1);
    expect(second.body.next_cursor).toBeNull();
    const ids = [...first.body.items, ...second.body.items].map(
      (i: { activity_id: string }) => i.activity_id,
    );
    expect(new Set(ids).size).toBe(4);

    await http()
      .get(`/v1/accounts/${payer.accountId}/activity?cursor=bad`)
      .set(bearer(payer.accessToken))
      .expect(400);
    await http()
      .get(`/v1/accounts/${payer.accountId}/activity?state=LOST`)
      .set(bearer(payer.accessToken))
      .expect(400);
  });

  it("another holder's account looks exactly like a missing one", async () => {
    const { payer, payee } = await pair();
    for (const path of ['activity', 'limits']) {
      const other = await http()
        .get(`/v1/accounts/${payee.accountId}/${path}`)
        .set(bearer(payer.accessToken))
        .expect(404);
      const missing = await http()
        .get(`/v1/accounts/00000000-0000-4000-8000-000000000000/${path}`)
        .set(bearer(payer.accessToken))
        .expect(404);
      expect(other.body.error.code).toBe(missing.body.error.code);
    }
    await http().get(`/v1/accounts/${payer.accountId}/activity`).expect(401);
  });
});

describe('account limits', () => {
  it('shows the placeholder limits and what was used today and this month', async () => {
    const { payer, payee } = await pair();
    const before = await http()
      .get(`/v1/accounts/${payer.accountId}/limits`)
      .set(bearer(payer.accessToken))
      .expect(200);
    expect(before.body).toMatchObject({
      currency: 'XAF',
      time_zone: 'Africa/Douala',
      per_operation_max_minor: '500000',
      daily: { max_minor: '1000000', used_minor: '0', remaining_minor: '1000000' },
      monthly: { max_minor: '3000000', used_minor: '0' },
      placeholder: true,
    });
    const sent = await pay(http, payer, payee, '10000');
    const after = await http()
      .get(`/v1/accounts/${payer.accountId}/limits`)
      .set(bearer(payer.accessToken))
      .expect(200);
    expect(after.body.daily.used_minor).toBe(sent.quote.total_debit_minor);
    expect(after.body.monthly.used_minor).toBe(sent.quote.total_debit_minor);
    expect(BigInt(after.body.daily.remaining_minor)).toBe(
      1_000_000n - BigInt(sent.quote.total_debit_minor),
    );
  });
});

describe('favorites', () => {
  it('are added from a lookup or a completed payment, never from a typed number', async () => {
    const { payer, payee } = await pair();
    const third = await signUpActive(http);
    const fromLookup = await http()
      .post('/v1/favorites')
      .set(bearer(payer.accessToken))
      .send({ beneficiary_lookup_id: await lookup(http, payer, payee), nickname: 'Maman' })
      .expect(201);
    expect(fromLookup.body).toMatchObject({
      nickname: 'Maman',
      display_name: 'Test U.',
      account_number: payee.accountNumber,
      available: true,
    });
    // Adding it again returns the same favorite.
    const again = await http()
      .post('/v1/favorites')
      .set(bearer(payer.accessToken))
      .send({ beneficiary_lookup_id: await lookup(http, payer, payee) })
      .expect(200);
    expect(again.body.favorite_id).toBe(fromLookup.body.favorite_id);

    const sent = await pay(http, payer, third, '1000');
    await http()
      .post('/v1/favorites')
      .set(bearer(payer.accessToken))
      .send({ order_id: sent.orderId })
      .expect(201);

    // Not from a draft order, not from someone else's lookup or order, not from a raw number.
    const draft = await order(http, payer, (await quote(http, payer, payee, '1000')).quote_id);
    await http()
      .post('/v1/favorites')
      .set(bearer(payer.accessToken))
      .send({ order_id: draft })
      .expect(404);
    await http()
      .post('/v1/favorites')
      .set(bearer(third.accessToken))
      .send({ order_id: sent.orderId })
      .expect(404);
    await http()
      .post('/v1/favorites')
      .set(bearer(payer.accessToken))
      .send({ account_number: payee.accountNumber })
      .expect(400);
    await http()
      .post('/v1/favorites')
      .set(bearer(payer.accessToken))
      .send({ order_id: sent.orderId, beneficiary_lookup_id: draft })
      .expect(400);

    const list = await http().get('/v1/favorites').set(bearer(payer.accessToken)).expect(200);
    expect(list.body.favorites).toHaveLength(2);
    expect(
      (await http().get('/v1/favorites').set(bearer(third.accessToken)).expect(200)).body.favorites,
    ).toEqual([]);
  });

  it('show whether the account can receive now, never why not; only the owner can remove one', async () => {
    const { payer, payee } = await pair();
    const fav = await http()
      .post('/v1/favorites')
      .set(bearer(payer.accessToken))
      .send({ beneficiary_lookup_id: await lookup(http, payer, payee) })
      .expect(201);
    await ctx.owner.query("UPDATE app.payment_accounts SET status = 'SUSPENDED' WHERE id = $1", [
      payee.accountId,
    ]);
    const list = await http().get('/v1/favorites').set(bearer(payer.accessToken)).expect(200);
    expect(list.body.favorites[0].available).toBe(false);
    expect(JSON.stringify(list.body)).not.toMatch(/SUSPENDED/);

    await http()
      .delete(`/v1/favorites/${fav.body.favorite_id}`)
      .set(bearer(payee.accessToken))
      .expect(404);
    await http()
      .delete(`/v1/favorites/${fav.body.favorite_id}`)
      .set(bearer(payer.accessToken))
      .expect(204);
    await http()
      .delete(`/v1/favorites/${fav.body.favorite_id}`)
      .set(bearer(payer.accessToken))
      .expect(404);
  });
});
