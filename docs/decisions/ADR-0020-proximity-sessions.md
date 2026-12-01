# ADR-0020 — Proximity sessions and QR rendezvous of the AP card

- Status: accepted (part of the AP card plan approved by Marc, 2026-12-01: PR 27)
- Source: guide "Intégrer la carte AP" v1.1 p. 10-12, 14-17 (T10, T11, T24); spec ch. 7, 16, 18

## Decisions

1. **What a session is.** `app.proximity_sessions`: two participants, each a person with a
   session, the account they act for (their own, or a business where they are OWNER, MANAGER or
   CASHIER) and the passkey of the device they used. Status
   `WAITING → PAIRED → READY → COMPLETED`, or `CANCELLED`; `EXPIRED` is computed from the window
   (only while no payment was started through the session). No PIN, no balance, no secret.
2. **Opaque rendezvous reference.** Opening a session returns once a reference `PX` + 20
   characters (Crockford base32, 100 random bits). Only its SHA-256 is stored. The QR payload is
   `aurelius:meet?v=1&ref=PX…`: versioned, small, exact, with no name, AP code or amount. The same
   reference will be exchanged over Bluetooth in PR 28.
3. **Both participants accepted by the server.** The partner presents the reference under their
   own session (`POST /proximity-sessions/join`). Malformed: 400. Unknown, expired, already
   joined or their own: the same 404, so references cannot be probed and nobody is shown as a
   partner unless the server paired them (T24). Each side then sees the other's verified identity
   (short name, or the business name), never an AP code or a balance. A session is visible only to
   its two participants, from the devices they joined with.
4. **One direction.** Each chooses Pay or Receive. Choosing the role the partner already chose is
   refused (`CONFLICT`, `reason: SAME_ROLE`) and nothing is set (T10); concurrent choices are
   serialized on the session row. Once the roles are complementary the server fixes the payer and
   the payee (`READY`) and changing sides is refused (`DIRECTION_ALREADY_SET`). The receiver may
   ask an amount; a business account can receive but never pay.
5. **Paying is the usual path.** The payer opens the session with `POST /v1/beneficiary-lookups
{ proximity_session_id }` (only the session's payer, from their device, while `READY` and in the
   window), then quote, order, PIN, passkey, risk and ledger as everywhere else. The quote and the
   order carry `proximity_session_id` (bound by the quote hash); the quote must match the amount
   asked. A business is paid as a `MERCHANT_PAYMENT`, a person as an `INTERNAL_TRANSFER`
   (existing fictional rules).
6. **Paid at most once, the same reference on both phones (T11).** At authorization the session is
   locked after the order and before the accounts and must be `READY` with no other payment
   engaged. The database checks again: an order copies its quote's session and must match its
   payer, payee, currency and amount, and be created while the session is `READY` and in its
   window; one completed order per session (unique index); the session turns `COMPLETED` only in
   the transaction of the ledger posting. The window bounds the order's creation, not the PIN: a
   session may expire after the order without erasing it (guide p. 16). Both participants see the
   order id and status in the session.
7. **Cancelling never erases a payment.** Either participant leaves while nothing is engaged
   (also enforced by a trigger). Sessions are never deleted; the guard trigger allows only the
   moves above, each on its own columns.
8. **Flags.** New flag `proximity_sessions_enabled` (QR rendezvous), turned on by migration 0020 for
   the simulation and shown as the card channel `proximity`. Sessions on the `BLE` channel also
   need `proximity_ble_enabled`, which stays off until the physical phone tests (T25-T28).
9. **No new error code.** `CONFLICT` with `reason` `SAME_ROLE`, `DIRECTION_ALREADY_SET`,
   `SESSION_NOT_ACTIVE` or `PAYMENT_IN_PROGRESS`; `NOT_FOUND`, `VALIDATION_FAILED`,
   `ACCOUNT_RESTRICTED`, `RATE_LIMITED`, `PERMISSION_DENIED` with `reason: FEATURE_DISABLED`.
   A failed order's status reason is `SESSION_NOT_PAYABLE`.

## Consequences

- Customer app: "À proximité" on the AP card (when the server opens it): show my QR, scan the
  partner's QR or type its reference, see the verified partner, choose Pay or Receive (with an
  optional amount), then the usual amount, review and PIN for the payer. The AP code and favorites
  stay one tap away when the camera is refused. The session screen polls every 2 s while open.
- Placeholders logged in `docs/decisions/README.md`: 2 min to join and to choose the roles, 5 min
  after the direction is set to create the order, 30 sessions and 30 join attempts per person per
  hour.
- Not covered: Bluetooth discovery and advertising (PR 28), NFC (closed). Sessions hold only ids,
  roles and times; they follow the retention of payment records they lead to.
