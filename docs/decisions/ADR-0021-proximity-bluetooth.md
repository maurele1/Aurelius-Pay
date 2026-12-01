# ADR-0021 — Bluetooth for the AP card's "Nearby"

- Status: accepted for the contract and the app side (part of the AP card plan approved by Marc,
  2026-12-01: PR 28). The native library is **not chosen yet**: Marc decides, with the physical
  phone tests T25-T28. `proximity_ble_enabled` stays off until then.
- Source: guide "Intégrer la carte AP" v1.1 p. 11-12 (R4-R6, R8); ADR-0020

## Decisions

1. **The radio only finds the partner; the server decides.** Each phone opens its own proximity
   session on the `BLE` channel (ADR-0020), publishes the AP service with that session's opaque
   reference, and scans for the same service. Choosing a phone in the list presents its
   reference to the server under the user's own session; the server pairs the two and each side
   sees the other's verified identity. Signal strength only sorts the list.
2. **What goes on the air.** Service UUID `5676d75f-9340-44fb-8eb9-422938bf9158`, characteristic
   `f967d9c8-1542-4c16-96b3-4672a1e569a2`, payload `AP1:` + the reference (26 bytes, versioned).
   No name, no AP code, no balance, no amount, no secret. Anything else heard is ignored, and the
   phone's own echo too.
3. **Explicit choice.** Phones heard are listed as "Nearby phone no. n", nearest first; the person
   always picks one, even when only one is around (guide p. 11, step 4). After pairing, the
   unused own session is cancelled.
4. **Radio lifetime.** Advertising and scanning start only when the person opens the Bluetooth
   screen, and stop on leaving it, on pairing (either side) and at the session's expiry.
5. **Permissions when needed.** The app reads the radio state without prompting; it asks the
   Bluetooth permission only when the person taps "Allow Bluetooth". Refused, off or unsupported:
   the QR, the AP code and favorites stay one tap away.
6. **Adapter.** `apps/customer-mobile/src/lib/radio.ts` defines `ProximityRadio` (state,
   requestPermission, advertise, scan, stop). The app ships `unavailableRadio` until a native
   implementation is plugged into `createServices()`. Tests use a fake radio.

## Native library (open)

Both roles are needed: central (scan) and peripheral (publish a service). Checked on 2026-12-01:

- `react-native-ble-plx` 3.5.1: mature, central only.
- Peripheral-only packages (`munim-bluetooth-peripheral` 0.4.4, `react-native-multi-ble-peripheral`
  0.1.8): small, single maintainer, not verified with Expo SDK 58 / React Native 0.88.
- A small in-house Expo module (CoreBluetooth on iOS, `BluetoothLeAdvertiser` and
  `BluetoothLeScanner` on Android) is the other option.

Any of them needs a development build (not Expo Go), the platform permissions in
`app.config.ts` (iOS `NSBluetoothAlwaysUsageDescription`; Android `BLUETOOTH_SCAN`,
`BLUETOOTH_ADVERTISE`, `BLUETOOTH_CONNECT`), and the physical tests T25-T28 before the flag opens.

## Consequences

- With the flag off (today), nothing changes for customers: no Bluetooth entry is shown.
- The server side is complete (ADR-0020: `channel: BLE` needs `proximity_ble_enabled`).
