/**
 * @jest-environment node
 */
import { normalizeWithdrawalCode, parseWithdrawalQr } from './withdrawal-qr';

const OP = '66666666-6666-4666-8666-666666666666';

describe('withdrawal QR and code', () => {
  it('reads the operation and the code of the customer app QR only', () => {
    expect(parseWithdrawalQr(`aurelius-wd:v1:${OP}:12345678`)).toEqual({
      operationId: OP,
      code: '12345678',
    });
    for (const bad of [
      `aurelius-wd:v2:${OP}:12345678`,
      `aurelius-wd:v1:${OP}:1234567`,
      `aurelius-wd:v1:not-a-uuid:12345678`,
      'aurelius:pay?v=1&acct=APCM1234567890123480',
      '',
    ]) {
      expect(parseWithdrawalQr(bad)).toBeNull();
    }
  });

  it('accepts a typed code with spaces or dashes, 8 digits exactly', () => {
    expect(normalizeWithdrawalCode('1234 5678')).toBe('12345678');
    expect(normalizeWithdrawalCode('1234-5678')).toBe('12345678');
    expect(normalizeWithdrawalCode('1234567')).toBeNull();
    expect(normalizeWithdrawalCode('1234567a')).toBeNull();
  });
});
