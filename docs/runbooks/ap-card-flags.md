# AP card flags (ADR-0018)

The AP card's channels are switched on and off by the server, in `app.feature_flags`. The
application role can only read the table: a change is a deployment step run by the schema owner,
recorded in the change log of the environment.

| Flag                         | What it controls                                                     | Initial value                          |
| ---------------------------- | -------------------------------------------------------------------- | -------------------------------------- |
| `quick_pay_enabled`          | `GET /v1/ap-card` and paying a business by its AP code               | on                                     |
| `qr_receive_enabled`         | Receive QR shown on the card                                         | on                                     |
| `payment_requests_enabled`   | Creating and opening payment requests (ADR-0019)                     | on (migration 0019)                    |
| `proximity_sessions_enabled` | Nearby by QR rendezvous: opening, joining, choosing roles (ADR-0020) | on (migration 0020)                    |
| `proximity_ble_enabled`      | Nearby (Bluetooth) entry                                             | off until physical phone tests T25-T28 |
| `nfc_enabled`                | NFC                                                                  | off (no eligible scenario)             |

## Change a flag

```sql
-- As the schema owner, in the target environment. Write why in the note.
UPDATE app.feature_flags
   SET enabled = false, note = 'Incident 2026-12-xx: card closed', updated_at = now()
 WHERE key = 'quick_pay_enabled';
```

The change applies at once on every API instance (the flag is read on each use).

## What a rollback does and does not do

- Turning `quick_pay_enabled` off stops new card intentions: the card answers `FEATURE_DISABLED`,
  business codes no longer resolve, and quotes from earlier business lookups are refused.
- It does **not** freeze accounts, cancel orders, delete ledger entries or change any balance.
  Orders already created keep their status, receipts and reconciliation as before.
- Freezing an account is a separate decision, taken in the operations portal.
