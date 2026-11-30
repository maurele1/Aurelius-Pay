import { describe, expect, it } from 'vitest';
import { bearer, signUpActive, useApi } from './harness.js';
import { fund, idem, lookup } from './payments-harness.js';

/**
 * TC-E06 (spec ch. 13, 25): a Cameroonian account used from abroad keeps Cameroon's fees and
 * taxes. The jurisdiction comes from the account and the rule, never from where the call comes
 * from. The API trusts one proxy here, so the forwarded address really is the client's address.
 */
const { ctx, http } = useApi({ TRUST_PROXY_HOPS: '1' });

const PARIS = '81.250.0.1';
const DOUALA = '41.202.207.1';

describe('a call from abroad (TC-E06)', () => {
  it("prices with the account's country, whatever the address, language or country header", async () => {
    const [payer, payee] = await Promise.all([signUpActive(http), signUpActive(http)]);
    await fund(ctx.owner, payer.accountId!, 100_000n);

    const quoteFrom = async (ip: string, headers: Record<string, string>) => {
      const lookupId = await lookup(http, payer, payee);
      const res = await http()
        .post('/v1/payment-quotes')
        .set(bearer(payer.accessToken))
        .set(idem())
        .set('X-Forwarded-For', ip)
        .set(headers)
        .send({
          payer_account_id: payer.accountId,
          beneficiary_lookup_id: lookupId,
          amount_minor: '10000',
          currency: 'XAF',
        })
        .expect(201);
      return res.body as { quote_id: string; fee_minor: string; taxes: unknown[] };
    };
    const home = await quoteFrom(DOUALA, { 'Accept-Language': 'fr-CM' });
    const abroad = await quoteFrom(PARIS, {
      'Accept-Language': 'fr-FR',
      'CF-IPCountry': 'FR',
      'X-Country': 'FR',
    });

    const { fee_minor, taxes } = home;
    expect(abroad).toMatchObject({ fee_minor, taxes, currency: 'XAF' });
    const rules = await ctx.owner.query<{ fee_rule_id: string; country: string; taxes: unknown }>(
      `SELECT q.fee_rule_id, f.country, q.taxes
         FROM app.payment_quotes q JOIN app.fee_rules f ON f.id = q.fee_rule_id
        WHERE q.id = ANY ($1) ORDER BY q.created_at`,
      [[home.quote_id, abroad.quote_id]],
    );
    expect(rules.rows).toHaveLength(2);
    expect(rules.rows[1]).toEqual(rules.rows[0]);
    expect(rules.rows[0]!.country).toBe('CM');

    // Seen from abroad, the account still shows its own country.
    const me = await http()
      .get('/v1/accounts')
      .set(bearer(payer.accessToken))
      .set('X-Forwarded-For', PARIS)
      .expect(200);
    expect(JSON.stringify(me.body)).toContain('"country":"CM"');
  });
});
