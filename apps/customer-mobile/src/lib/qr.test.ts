import { checkDigits } from '../../../../services/api/src/accounts/account-number';
import { parseMeetQr, parsePayUri, parseReceiveQr, receiveQrPayload } from './qr';

const body = 'APCM12345678901234';
const number = `${body}${checkDigits(body)}`;

describe('receive QR', () => {
  it('carries only the account number and reads back exactly', () => {
    const payload = receiveQrPayload(number);
    expect(payload).toBe(`aurelius:pay?v=1&acct=${number}`);
    expect(parseReceiveQr(payload)).toBe(number);
  });

  it('accepts nothing else', () => {
    for (const bad of [
      number,
      `https://evil.example/?acct=${number}`,
      `aurelius:pay?v=2&acct=${number}`,
      `aurelius:pay?v=1&acct=${number}&amount=5000`,
      `aurelius:pay?v=1&acct=${number}&acct=${number}`,
      'aurelius:pay?v=1&acct=APCM00000000000000000',
      'aurelius:pay?v=1',
    ]) {
      expect(parseReceiveQr(bad)).toBeNull();
    }
  });
});

describe('pay codes', () => {
  const loc = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
  const token = `pl1_${'A'.repeat(22)}.${'b'.repeat(43)}`;

  it('reads an account, a merchant location and a payment link', () => {
    expect(parsePayUri(receiveQrPayload(number))).toEqual({
      kind: 'account',
      accountNumber: number,
    });
    expect(parsePayUri(`aurelius:pay?v=1&loc=${loc}`)).toEqual({
      kind: 'location',
      locationId: loc,
    });
    expect(parsePayUri(`aurelius:pay?v=1&link=${token}`)).toEqual({ kind: 'link', token });
    // A pasted link token alone is accepted too.
    expect(parsePayUri(` ${token} `)).toEqual({ kind: 'link', token });
  });

  it('refuses amounts, extra fields and malformed values', () => {
    for (const bad of [
      `aurelius:pay?v=1&loc=${loc}&amount=100`,
      'aurelius:pay?v=1&loc=not-a-uuid',
      `aurelius:pay?v=1&link=${token}x`,
      `aurelius:pay?v=1&acct=${number}&loc=${loc}`,
      `https://pay.example/?link=${token}`,
      'aurelius:pay?v=1&other=1',
    ]) {
      expect(parsePayUri(bad)).toBeNull();
    }
    expect(parseReceiveQr(`aurelius:pay?v=1&loc=${loc}`)).toBeNull();
  });
});

describe('rendezvous QR (ADR-0020)', () => {
  const ref = 'PX0123456789ABCDEFGHJK';

  it('reads back the opaque reference', () => {
    expect(parseMeetQr(`aurelius:meet?v=1&ref=${ref}`)).toBe(ref);
  });

  it('accepts nothing else: versioned, small, exact', () => {
    for (const bad of [
      ref,
      `aurelius:meet?v=2&ref=${ref}`,
      `aurelius:meet?v=1&ref=${ref}&amount=5000`,
      `aurelius:meet?v=1&ref=${ref}&ref=${ref}`,
      'aurelius:meet?v=1&ref=PX0123456789ABCDEFGHJI',
      'aurelius:meet?v=1&ref=px0123456789abcdefghjk',
      `https://evil.example/?ref=${ref}`,
      `aurelius:pay?v=1&ref=${ref}`,
      `aurelius:meet?v=1&ref=${ref}${'0'.repeat(40)}`,
    ]) {
      expect(parseMeetQr(bad)).toBeNull();
    }
  });
});
