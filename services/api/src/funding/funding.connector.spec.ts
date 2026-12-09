import { describe, expect, it } from 'vitest';
import {
  type CardChargeback,
  type FundingNotice,
  SimulatedFundingConnector,
  signFundingMessage,
  signFundingNotice,
} from './funding.connector.js';

const key = Buffer.alloc(32, 7);
const notice: FundingNotice = {
  notice_id: 'N-1',
  method: 'MTN_MOMO',
  reference: 'TU-ABC',
  provider_reference: 'SIM-MTN_MOMO-x',
  status: 'SUCCEEDED',
  currency: 'XAF',
  amount_minor: '10000',
};

describe('SimulatedFundingConnector (ADR-0028)', () => {
  it('is flagged as a simulation and refuses production', () => {
    expect(new SimulatedFundingConnector({ appEnv: 'test', key }).simulation).toBe(true);
    expect(() => new SimulatedFundingConnector({ appEnv: 'production', key })).toThrow(
      /production/,
    );
  });

  it('accepts only a notice signed with its key, unchanged', () => {
    const c = new SimulatedFundingConnector({ appEnv: 'test', key });
    const sig = signFundingNotice(key, notice);
    expect(c.verifyNotice(notice, sig)).toBe(true);
    expect(c.verifyNotice({ ...notice, amount_minor: '100000' }, sig)).toBe(false);
    expect(c.verifyNotice(notice, signFundingNotice(Buffer.alloc(32, 8), notice))).toBe(false);
    expect(c.verifyNotice(notice, undefined)).toBe(false);
    // Without a key, every notice is refused.
    expect(
      new SimulatedFundingConnector({ appEnv: 'test', key: null }).verifyNotice(notice, sig),
    ).toBe(false);
  });

  it('accepts only a chargeback signed with its key, and never a notice signature for it', () => {
    const c = new SimulatedFundingConnector({ appEnv: 'test', key });
    const cb: CardChargeback = {
      chargeback_id: 'CB-1',
      method: 'CARD',
      reference: 'TU-ABC',
      provider_reference: 'SIM-CARD-x',
      currency: 'XAF',
      amount_minor: '10000',
      reason_code: 'FRAUD_4837',
    };
    const sig = signFundingMessage(key, cb);
    expect(c.verifyChargeback(cb, sig)).toBe(true);
    expect(c.verifyChargeback({ ...cb, amount_minor: '1' }, sig)).toBe(false);
    expect(c.verifyChargeback(cb, signFundingNotice(key, notice))).toBe(false);
    expect(c.verifyChargeback(cb, undefined)).toBe(false);
  });

  it('accepts a partner request only for the route it was signed for (ADR-0031)', () => {
    const c = new SimulatedFundingConnector({ appEnv: 'test', key });
    const body = { account_number: 'APCM1111222233334444' };
    const route = 'POST /simulated-corridor/beneficiary-checks';
    const sig = signFundingMessage(key, { route, ...body });
    expect(c.verifyPartnerRequest({ route, ...body }, sig)).toBe(true);
    expect(
      c.verifyPartnerRequest({ route: 'POST /simulated-corridor/inbound-quotes', ...body }, sig),
    ).toBe(false);
    expect(c.verifyPartnerRequest({ route, ...body }, undefined)).toBe(false);
  });

  it('asks mobile money payers to approve on their phone and card payers to use a hosted page', async () => {
    const c = new SimulatedFundingConnector({ appEnv: 'test', key });
    const momo = await c.startCollection({
      method: 'ORANGE_MONEY',
      reference: 'TU-1',
      currency: 'XAF',
      amountMinor: 5000n,
      payerPhone: '+237690000000',
    });
    expect(momo).toMatchObject({ next: { kind: 'APPROVE_ON_PHONE' }, simulation: true });
    const card = await c.startCollection({
      method: 'CARD',
      reference: 'TU-2',
      currency: 'XAF',
      amountMinor: 5000n,
    });
    expect(card.next).toMatchObject({ kind: 'HOSTED_PAGE' });
    expect(card.providerReference).not.toBe(momo.providerReference);
  });
});
