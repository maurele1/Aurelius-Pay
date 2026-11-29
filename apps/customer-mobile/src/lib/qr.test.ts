import { checkDigits } from '../../../../services/api/src/accounts/account-number';
import { parseReceiveQr, receiveQrPayload } from './qr';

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
