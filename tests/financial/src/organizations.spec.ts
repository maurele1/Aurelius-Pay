import { describe, expect, it } from 'vitest';
import {
  createOrg,
  grant,
  linkBusiness,
  registrationNumber,
} from '../../e2e/src/business-harness.js';
import { bearer, signUpActive, useApi } from '../../e2e/src/harness.js';
import { idem } from '../../e2e/src/payments-harness.js';

/** Phase 5 part 1 (ADR-0005): business accounts and memberships under concurrency. */
const { ctx, http } = useApi();

describe('organizations under concurrency', () => {
  it('two owners revoking each other at once leave exactly one owner', async () => {
    const a = await linkBusiness(http, await signUpActive(http));
    const org = await createOrg(http, a);
    const b = await linkBusiness(http, await signUpActive(http));
    await grant(http, a, org.organization_id, b, 'OWNER');
    const members = await http()
      .get(`/v1/organizations/${org.organization_id}/memberships`)
      .set(bearer(a.businessToken))
      .expect(200);
    const [ma, mb] = members.body.members as Array<{ membership_id: string }>;

    const results = await Promise.all([
      http()
        .delete(`/v1/organizations/${org.organization_id}/memberships/${mb!.membership_id}`)
        .set(bearer(a.businessToken))
        .send({ reason: 'Race A' }),
      http()
        .delete(`/v1/organizations/${org.organization_id}/memberships/${ma!.membership_id}`)
        .set(bearer(b.businessToken))
        .send({ reason: 'Race B' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([204, 404]);
    const owners = await ctx.owner.query(
      `SELECT count(*)::int AS n FROM app.organization_memberships
        WHERE organization_id = $1 AND role = 'OWNER' AND revoked_at IS NULL`,
      [org.organization_id],
    );
    expect(owners.rows[0].n).toBe(1);
  });

  it('the same registration sent twice at once opens one organization and one account', async () => {
    const owner = await linkBusiness(http, await signUpActive(http));
    const body = {
      legal_name: 'Course SARL',
      registration_number: registrationNumber(),
      country: 'CM',
      address: 'Deido, Douala',
    };
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        http().post('/v1/organizations').set(bearer(owner.businessToken)).set(idem()).send(body),
      ),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
    const accounts = await ctx.owner.query(
      `SELECT count(*)::int AS n FROM app.payment_accounts pa JOIN app.organizations o ON o.id = pa.organization_id
        WHERE o.registration_number = $1`,
      [body.registration_number.toUpperCase()],
    );
    expect(accounts.rows[0].n).toBe(1);
    const { rows } = await ctx.owner.query('SELECT * FROM ledger.verify_balances()');
    expect(rows).toEqual([]);
  });

  it('a payment account has exactly one holder, and a business wallet never goes negative', async () => {
    const owner = await linkBusiness(http, await signUpActive(http));
    const org = await createOrg(http, owner);
    await expect(
      ctx.owner.query(
        `UPDATE app.payment_accounts SET user_id = (SELECT id FROM app.users LIMIT 1) WHERE id = $1`,
        [org.account.account_id],
      ),
    ).rejects.toThrow(/payment_accounts_one_holder/);
    const wallet = await ctx.owner.query<{ ledger_account_id: string }>(
      'SELECT ledger_account_id FROM app.payment_accounts WHERE id = $1',
      [org.account.account_id],
    );
    const sink = await ctx.owner.query<{ id: string }>(
      `SELECT ledger.open_account('AURELIUS_SIM', 'XAF', 'PROTECTED_BANK_ASSET', 'TEST_SINK:' || gen_random_uuid()) AS id`,
    );
    await expect(
      ctx.owner.query(
        `SELECT ledger.post_transaction($1, 'AURELIUS_SIM', 'XAF', current_date, NULL, $2)`,
        [
          `test-overdraft-${org.organization_id}`,
          JSON.stringify([
            { account_id: wallet.rows[0]!.ledger_account_id, side: 'DEBIT', amount_minor: '1' },
            { account_id: sink.rows[0]!.id, side: 'CREDIT', amount_minor: '1' },
          ]),
        ],
      ),
    ).rejects.toThrow();
  });
});
