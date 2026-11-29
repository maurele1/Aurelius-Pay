import { p256 } from '@noble/curves/nist.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { fromBase64url, toBase64url, utf8 } from './base64url';
import { type CborValue, encodeCbor } from './cbor';
import {
  type AuthenticationJSON,
  type CreationOptionsJSON,
  PasskeyCancelled,
  type PasskeyProvider,
  type RegistrationJSON,
  type RequestOptionsJSON,
} from './passkey';

/** Origins the API accepts only outside production (SIMULATED_PASSKEY_SCHEME), one per app. */
export const SIMULATED_ORIGIN = 'aurelius-sim://customer-mobile';
export const SIMULATED_AGENT_ORIGIN = 'aurelius-sim://agent-mobile';
const STORE_KEY = 'aurelius.simulated-passkey.v1';

export interface KeyStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

export type RandomBytes = (n: number) => Uint8Array;

interface StoredKey {
  credentialId: string;
  secretKey: string;
  userHandle: string;
  rpId: string;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/**
 * SIMULATED platform passkey: ES256, "none" attestation, signature count always 0 like synced
 * passkeys. Real WebAuthn structures, so the server verifies it exactly like a phone's passkey.
 * Development and tests only.
 */
export class SimulatedPasskey implements PasskeyProvider {
  readonly simulated = true;

  constructor(
    appEnv: string,
    private readonly store: KeyStore,
    private readonly random: RandomBytes,
    private readonly origin = SIMULATED_ORIGIN,
  ) {
    if (appEnv === 'production') {
      throw new Error('SIMULATION: the simulated passkey refuses APP_ENV=production');
    }
  }

  private clientData(type: string, challenge: string): Uint8Array {
    return utf8(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }));
  }

  async create(options: CreationOptionsJSON): Promise<RegistrationJSON> {
    const rpId = options.rp.id;
    if (!rpId) throw new PasskeyCancelled();
    const secretKey = p256.utils.randomSecretKey(this.random(48));
    const credentialId = this.random(32);
    const pub = p256.getPublicKey(secretKey, false); // 0x04 || x || y
    const cose = new Map<CborValue, CborValue>([
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, pub.slice(1, 33)],
      [-3, pub.slice(33, 65)],
    ]);
    const idLen = new Uint8Array([credentialId.length >> 8, credentialId.length & 0xff]);
    const authData = concat(
      sha256(utf8(rpId)),
      new Uint8Array([0x45]), // UP | UV | AT
      new Uint8Array(4), // sign count 0
      new Uint8Array(16), // AAGUID
      idLen,
      credentialId,
      encodeCbor(cose),
    );
    const attestationObject = encodeCbor(
      new Map<CborValue, CborValue>([
        ['fmt', 'none'],
        ['attStmt', new Map<CborValue, CborValue>()],
        ['authData', authData],
      ]),
    );
    const stored: StoredKey = {
      credentialId: toBase64url(credentialId),
      secretKey: toBase64url(secretKey),
      userHandle: options.user.id,
      rpId,
    };
    await this.store.set(STORE_KEY, JSON.stringify(stored));
    const id = stored.credentialId;
    return {
      id,
      rawId: id,
      type: 'public-key',
      response: {
        clientDataJSON: toBase64url(this.clientData('webauthn.create', options.challenge)),
        attestationObject: toBase64url(attestationObject),
        transports: ['internal'],
      },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    };
  }

  async get(options: RequestOptionsJSON): Promise<AuthenticationJSON> {
    const raw = await this.store.get(STORE_KEY);
    if (!raw) throw new PasskeyCancelled();
    const key = JSON.parse(raw) as StoredKey;
    if (options.rpId && options.rpId !== key.rpId) throw new PasskeyCancelled();
    const allowed = options.allowCredentials ?? [];
    if (allowed.length > 0 && !allowed.some((c) => c.id === key.credentialId)) {
      throw new PasskeyCancelled();
    }
    const clientDataJSON = this.clientData('webauthn.get', options.challenge);
    const authData = concat(
      sha256(utf8(key.rpId)),
      new Uint8Array([0x05]), // UP | UV
      new Uint8Array(4), // sign count 0
    );
    const signature = p256.sign(
      concat(authData, sha256(clientDataJSON)),
      fromBase64url(key.secretKey),
      {
        format: 'der',
      },
    );
    return {
      id: key.credentialId,
      rawId: key.credentialId,
      type: 'public-key',
      response: {
        clientDataJSON: toBase64url(clientDataJSON),
        authenticatorData: toBase64url(authData),
        signature: toBase64url(signature),
        userHandle: key.userHandle,
      },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    };
  }
}
