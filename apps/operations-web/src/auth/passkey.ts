import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import type { PasskeyOptions, PasskeyResponse } from '../api/client';

/** The browser's own WebAuthn (real passkeys; the portal has no simulated authenticator). */
export interface Passkey {
  get(options: PasskeyOptions): Promise<PasskeyResponse>;
  create(options: PasskeyOptions): Promise<PasskeyResponse>;
}

export class PasskeyCancelled extends Error {}

const cancelled = (e: unknown) =>
  e instanceof Error && (e.name === 'NotAllowedError' || e.name === 'AbortError');

export const browserPasskey: Passkey = {
  async get(options) {
    try {
      return (await startAuthentication({
        optionsJSON: options as unknown as Parameters<typeof startAuthentication>[0]['optionsJSON'],
      })) as unknown as PasskeyResponse;
    } catch (e) {
      throw cancelled(e) ? new PasskeyCancelled() : e;
    }
  },
  async create(options) {
    try {
      return (await startRegistration({
        optionsJSON: options as unknown as Parameters<typeof startRegistration>[0]['optionsJSON'],
      })) as unknown as PasskeyResponse;
    } catch (e) {
      throw cancelled(e) ? new PasskeyCancelled() : e;
    }
  },
};
