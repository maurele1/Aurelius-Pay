import { decodeRadioPayload, encodeRadioPayload, RADIO_PAYLOAD_MAX } from './radio';

describe('Bluetooth payload (ADR-0021)', () => {
  const ref = 'PX0123456789ABCDEFGHJK';

  it('carries only the opaque reference, small enough for an advertisement', () => {
    const payload = encodeRadioPayload(ref);
    expect(payload).toBe(`AP1:${ref}`);
    expect(payload.length).toBeLessThanOrEqual(RADIO_PAYLOAD_MAX);
    expect(decodeRadioPayload(payload)).toBe(ref);
  });

  it('refuses to send anything but a reference', () => {
    expect(() => encodeRadioPayload('APCM12345678901234')).toThrow();
  });

  it('ignores anything else it hears', () => {
    for (const bad of [
      ref,
      `AP2:${ref}`,
      `AP1:${ref}X`,
      'AP1:PX0123456789ABCDEFGHJI',
      `AP1:${ref.toLowerCase()}`,
      `aurelius:meet?v=1&ref=${ref}`,
      '',
    ]) {
      expect(decodeRadioPayload(bad)).toBeNull();
    }
  });
});
