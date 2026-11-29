/**
 * Passkeys (spec ch. 6: login = passkey/WebAuthn, the server verifies the challenge).
 * Two providers behind one interface (Phase 4 plan, option A approved by Marc 2026-11-29):
 * - native: the phone's platform passkey (react-native-passkey). Needs our own domain and the
 *   Apple/Google association files before it can work (not available yet).
 * - SIMULATED: a software key kept in the phone's secure store, for development and tests only.
 *   It shows the SIMULATION banner, refuses APP_ENV=production, and the API refuses its origin
 *   in production (services/api/src/config.ts).
 */
export interface CreationOptionsJSON {
  challenge: string;
  rp: { id?: string; name: string };
  user: { id: string; name: string; displayName: string };
  excludeCredentials?: Array<{ id: string; type: 'public-key' }>;
  [key: string]: unknown;
}

export interface RequestOptionsJSON {
  challenge: string;
  rpId?: string;
  allowCredentials?: Array<{ id: string; type: 'public-key' }>;
  [key: string]: unknown;
}

export interface RegistrationJSON {
  id: string;
  rawId: string;
  type: 'public-key';
  response: { clientDataJSON: string; attestationObject: string; transports?: string[] };
  clientExtensionResults: Record<string, never>;
  authenticatorAttachment: 'platform';
}

export interface AuthenticationJSON {
  id: string;
  rawId: string;
  type: 'public-key';
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle?: string;
  };
  clientExtensionResults: Record<string, never>;
  authenticatorAttachment: 'platform';
}

export interface PasskeyProvider {
  /** True for the development-only software passkey: the app then shows SIMULATION. */
  readonly simulated: boolean;
  create(options: CreationOptionsJSON): Promise<RegistrationJSON>;
  get(options: RequestOptionsJSON): Promise<AuthenticationJSON>;
}

export class PasskeyCancelled extends Error {
  constructor() {
    super('Passkey operation cancelled or not available');
  }
}
