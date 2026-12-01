import { MEET_REFERENCE } from './qr';

/**
 * Bluetooth Low Energy contract of the AP card's "Nearby" (guide p. 11, ADR-0021).
 *
 * Each phone opens its own proximity session (channel BLE), publishes the AP service with that
 * session's opaque reference, and scans for the same service. The radio carries only the
 * reference: no name, no AP code, no balance, no amount, no secret. Choosing a found phone
 * presents its reference to the server under the user's own session; the server pairs the two
 * and shows each the other's verified identity. Signal strength only sorts the list; it proves
 * neither identity nor consent.
 *
 * The native library is plugged in behind this interface (decision pending, ADR-0021). Until then
 * the app uses `unavailableRadio`, and the Nearby screen offers QR, AP code and favorites.
 */

/** The AP service, constant for every phone (not tied to any person or account). */
export const AP_SERVICE_UUID = '5676d75f-9340-44fb-8eb9-422938bf9158';
/** The characteristic (and service data) carrying the payload. */
export const AP_REFERENCE_CHAR_UUID = 'f967d9c8-1542-4c16-96b3-4672a1e569a2';

const PAYLOAD_PREFIX = 'AP1:';
/** 4 + 22 bytes: fits a legacy advertisement's service data and any characteristic. */
export const RADIO_PAYLOAD_MAX = 26;

export type RadioState = 'ready' | 'off' | 'unauthorized' | 'unsupported';

export interface RadioPeer {
  /** Local, temporary id of the remote phone given by the OS (never sent to the server). */
  deviceId: string;
  reference: string;
  /** dBm; used only to sort, never as a proof. */
  rssi: number | null;
}

export interface ProximityRadio {
  /** What this phone can do now; never prompts. */
  state(): Promise<RadioState>;
  /** Asks the Bluetooth permissions, only when the person starts Nearby. */
  requestPermission(): Promise<RadioState>;
  /** Publishes the AP service with this payload (central and peripheral roles both needed). */
  advertise(payload: string): Promise<void>;
  /** Scans for the AP service; each decoded payload is reported, possibly many times. */
  scan(onPayload: (payload: string, deviceId: string, rssi: number | null) => void): Promise<void>;
  /** Stops advertising and scanning; safe to call at any time and more than once. */
  stop(): Promise<void>;
}

export function encodeRadioPayload(reference: string): string {
  if (!MEET_REFERENCE.test(reference)) throw new Error('Invalid proximity reference');
  return `${PAYLOAD_PREFIX}${reference}`;
}

/** The reference in a received payload, or null for anything that is not our exact format. */
export function decodeRadioPayload(payload: string): string | null {
  if (payload.length > RADIO_PAYLOAD_MAX || !payload.startsWith(PAYLOAD_PREFIX)) return null;
  const ref = payload.slice(PAYLOAD_PREFIX.length);
  return MEET_REFERENCE.test(ref) ? ref : null;
}

/** Default: no native Bluetooth module in this build. */
const notInThisBuild = () => Promise.reject(new Error('Bluetooth is not available in this build'));
export const unavailableRadio: ProximityRadio = {
  state: () => Promise.resolve('unsupported'),
  requestPermission: () => Promise.resolve('unsupported'),
  advertise: notInThisBuild,
  scan: notInThisBuild,
  stop: () => Promise.resolve(),
};
