/**
 * @jest-environment node
 */
import { randomBytes } from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { SIMULATED_ORIGIN, SimulatedPasskey } from '@aurelius/security/src/simulated-passkey';

function memoryStore() {
  const m = new Map<string, string>();
  return {
    get: async (k: string) => m.get(k) ?? null,
    set: async (k: string, v: string) => void m.set(k, v),
  };
}
const random = (n: number) => new Uint8Array(randomBytes(n));

describe('SIMULATED passkey', () => {
  it('is verified by the same WebAuthn library as the API, for signup and login', async () => {
    const passkey = new SimulatedPasskey('development', memoryStore(), random);
    const reg = await generateRegistrationOptions({
      rpName: 'AURELIUS PAY',
      rpID: 'localhost',
      userName: 'test',
      authenticatorSelection: { userVerification: 'required' },
    });
    const created = await passkey.create(reg as never);
    const registration = await verifyRegistrationResponse({
      response: created,
      expectedChallenge: reg.challenge,
      expectedOrigin: SIMULATED_ORIGIN,
      expectedRPID: 'localhost',
      requireUserVerification: true,
    });
    expect(registration.verified).toBe(true);
    const cred = registration.registrationInfo!.credential;

    for (let i = 0; i < 2; i++) {
      const auth = await generateAuthenticationOptions({
        rpID: 'localhost',
        userVerification: 'required',
      });
      const assertion = await passkey.get(auth as never);
      const verified = await verifyAuthenticationResponse({
        response: assertion,
        expectedChallenge: auth.challenge,
        expectedOrigin: SIMULATED_ORIGIN,
        expectedRPID: 'localhost',
        requireUserVerification: true,
        credential: { id: cred.id, publicKey: cred.publicKey, counter: cred.counter },
      });
      expect(verified.verified).toBe(true);
    }
  });

  it('refuses to exist in production', () => {
    expect(() => new SimulatedPasskey('production', memoryStore(), random)).toThrow(/SIMULATION/);
  });

  it('will not answer for another credential or relying party', async () => {
    const passkey = new SimulatedPasskey('test', memoryStore(), random);
    await expect(passkey.get({ challenge: 'x' })).rejects.toThrow();
    await passkey.create({
      challenge: 'y',
      rp: { id: 'localhost', name: 'x' },
      user: { id: 'u', name: 'u', displayName: 'u' },
    });
    await expect(passkey.get({ challenge: 'x', rpId: 'other.example' })).rejects.toThrow();
    await expect(
      passkey.get({ challenge: 'x', allowCredentials: [{ id: 'nope', type: 'public-key' }] }),
    ).rejects.toThrow();
  });
});
