import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signPaymentLink, verifyPaymentLink } from './payment-links.js';

const KEY = Buffer.alloc(32, 3);
const OTHER = Buffer.alloc(32, 4);

describe('payment links', () => {
  it('round-trips the link id under the same key', () => {
    const id = randomUUID();
    const token = signPaymentLink(KEY, id);
    expect(token).toMatch(/^pl1_[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
    expect(verifyPaymentLink(KEY, token)).toBe(id);
  });

  it('carries nothing but the id and the signature', () => {
    const token = signPaymentLink(KEY, randomUUID());
    expect(token.length).toBe(4 + 22 + 1 + 43);
  });

  it('refuses another key, a changed id, a changed signature and garbage', () => {
    const id = randomUUID();
    const token = signPaymentLink(KEY, id);
    expect(verifyPaymentLink(OTHER, token)).toBeNull();
    const other = signPaymentLink(KEY, randomUUID());
    // Signature of one link on the id of another.
    expect(verifyPaymentLink(KEY, `${token.split('.')[0]}.${other.split('.')[1]}`)).toBeNull();
    // The last character carries unused low bits: no other spelling of it is accepted.
    for (let i = 0; i < 500; i++) {
      const t = signPaymentLink(KEY, randomUUID());
      const flipped = t.slice(0, -1) + (t.endsWith('A') ? 'B' : 'A');
      expect(verifyPaymentLink(KEY, flipped)).toBeNull();
    }
    expect(verifyPaymentLink(KEY, 'pl1_abc.def')).toBeNull();
    expect(verifyPaymentLink(KEY, '')).toBeNull();
  });
});
