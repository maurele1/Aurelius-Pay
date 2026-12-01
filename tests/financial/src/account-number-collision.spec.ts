import { describe, expect, it, vi } from 'vitest';
import * as numbers from '../../../services/api/src/accounts/account-number.js';
import { createOrg, linkBusiness } from '../../e2e/src/business-harness.js';
import { signUpActive, useApi } from '../../e2e/src/harness.js';

/**
 * AP code attribution under a forced collision (guide T38, ADR-0018): the generator is made to
 * return a number that already belongs to someone. The new business gets another number and the
 * existing holder keeps theirs: a code is never shared or reassigned.
 */
vi.mock('../../../services/api/src/accounts/account-number.js', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('../../../services/api/src/accounts/account-number.js')>();
  return { ...real, generateAccountNumber: vi.fn(real.generateAccountNumber) };
});

const { ctx, http } = useApi();

describe('AP code attribution', () => {
  it('retries on a collision and never gives an existing code to a new business', async () => {
    const holder = await signUpActive(http);
    const owner = await linkBusiness(http, await signUpActive(http));
    const generator = vi.mocked(numbers.generateAccountNumber);
    const before = generator.mock.calls.length;
    generator.mockImplementationOnce(() => holder.accountNumber!);

    const org = await createOrg(http, owner, 'Boutique Collision SARL');
    // The taken number first, then a fresh one.
    expect(generator.mock.calls.length - before).toBe(2);
    expect(org.account.account_number).not.toBe(holder.accountNumber);

    const { rows } = await ctx.owner.query<{ payment_account_id: string }>(
      'SELECT payment_account_id FROM app.account_numbers WHERE account_number = $1',
      [holder.accountNumber],
    );
    expect(rows).toEqual([{ payment_account_id: holder.accountId }]);
    const shop = await ctx.owner.query<{ account_number: string }>(
      'SELECT account_number FROM app.payment_accounts WHERE id = $1',
      [org.account.account_id],
    );
    expect(shop.rows[0]!.account_number).toBe(org.account.account_number);
  });
});
