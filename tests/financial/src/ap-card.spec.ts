import { describe, expect, it } from 'vitest';
import { createOrg, linkBusiness } from '../../e2e/src/business-harness.js';
import { signUpActive, useApi } from '../../e2e/src/harness.js';
import { quote } from '../../e2e/src/payments-harness.js';

/**
 * AP card (ADR-0018): the price of a payment follows its payee, in the database. A business is
 * only ever paid as a MERCHANT_PAYMENT or BILL_PAYMENT, a person never as one, whatever the code.
 */
const { ctx, http } = useApi();

/** Copies an existing quote with other values, as the schema owner (no application check). */
async function copyQuote(quoteId: string, changes: Record<string, string>) {
  return ctx.owner.query(
    `INSERT INTO app.payment_quotes
     SELECT (jsonb_populate_record(NULL::app.payment_quotes,
               to_jsonb(q) || jsonb_build_object('id', gen_random_uuid()) || $2::jsonb)).*
       FROM app.payment_quotes q WHERE q.id = $1`,
    [quoteId, JSON.stringify(changes)],
  );
}

describe('AP card: payee kind and operation type', () => {
  it('refuses a transfer quote to a business account and a merchant quote to a person', async () => {
    const owner = await linkBusiness(http, await signUpActive(http));
    const org = await createOrg(http, owner, 'Boutique Garde SARL');
    const payer = await signUpActive(http);
    const payee = await signUpActive(http);
    const q = await quote(http, payer, payee, '500');

    await expect(
      copyQuote(q.quote_id, { payee_account_id: org.account.account_id }),
    ).rejects.toThrow(/INTERNAL_TRANSFER never pays a business account/);
    await expect(
      copyQuote(q.quote_id, {
        operation_type: 'MERCHANT_PAYMENT',
      }),
    ).rejects.toThrow(/MERCHANT_PAYMENT pays a business account/);
  });

  it('keeps the feature flags out of the application role', async () => {
    const { rows } = await ctx.owner.query<{ update: boolean; insert: boolean; select: boolean }>(
      `SELECT has_table_privilege('aurelius_app', 'app.feature_flags', 'UPDATE') AS update,
              has_table_privilege('aurelius_app', 'app.feature_flags', 'INSERT') AS insert,
              has_table_privilege('aurelius_app', 'app.feature_flags', 'SELECT') AS select`,
    );
    expect(rows[0]).toEqual({ update: false, insert: false, select: true });
  });
});
