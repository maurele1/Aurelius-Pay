/**
 * @jest-environment node
 */
import { isoCBOR } from '@simplewebauthn/server/helpers';
import fc from 'fast-check';
import { fromBase64url, toBase64url } from '@aurelius/security/src/base64url';
import { encodeCbor } from '@aurelius/security/src/cbor';

describe('encodings used by the simulated passkey', () => {
  it('base64url matches Node for any bytes (property)', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 300 }), (bytes) => {
        const ours = toBase64url(bytes);
        expect(ours).toBe(Buffer.from(bytes).toString('base64url'));
        expect([...fromBase64url(ours)]).toEqual([...bytes]);
      }),
    );
  });

  it('CBOR decodes back with the server library', () => {
    const value = new Map<number | string, unknown>([
      [1, 2],
      [-1, 1],
      [-300, 70000],
      ['fmt', 'none'],
      ['bytes', new Uint8Array(300).fill(7)],
    ]);
    const decoded = isoCBOR.decodeFirst<Map<number | string, unknown>>(
      new Uint8Array(encodeCbor(value as never)),
    );
    expect(decoded.get(1)).toBe(2);
    expect(decoded.get(-300)).toBe(70000);
    expect(decoded.get('fmt')).toBe('none');
    expect((decoded.get('bytes') as Uint8Array).length).toBe(300);
  });
});
