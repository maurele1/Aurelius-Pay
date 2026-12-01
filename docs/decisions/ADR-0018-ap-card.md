# ADR-0018 — The AP card: one entry point over the existing account

- Status: accepted (plan approved by Marc, 2026-12-01, "Go, plan complet")
- Source: guide "Intégrer la carte AP" v1.1 (1 Dec 2026), spec ch. 5, 7, 8, 16, 18
- Plan and audit: Claude Doc "Carte AP : audit et plan d'intégration"

## Context

The guide asks for a fast way to pay and receive (public code, favorites, payment requests, QR,
Bluetooth, NFC later) that reuses what exists: one app, one account, one balance, one history,
the PIN for every customer debit. The audit found almost everything already built: account
numbers, beneficiary lookups, favorites, quotes, orders, PIN + passkey proofs, risk, the ledger,
receive and location QR codes, payment links and the collections view. This ADR covers the first
slice (lots 1-2 of the guide: PR 25). Payment requests, proximity sessions and Bluetooth follow in
their own PRs.

## Decisions

1. **The AP code is the account number.** `AP` + country + 14 random digits + 2 check digits,
   assigned by the accounts service when the account opens (a person after identity and PIN, a
   business when it is verified), unique, recorded forever in `app.account_numbers`, never
   reassigned. No alias table, no second balance. Reading the card never creates anything.
2. **`GET /v1/ap-card`** returns where the caller can receive: their own account, plus each
   business where they are OWNER, MANAGER or CASHIER (payroll roles do not receive for the shop),
   with the code, the name a payer sees, the real status and `can_receive`, and the channels the
   server allows. No balance and no history.
3. **A business can be paid by its AP code.** `POST /v1/beneficiary-lookups` with an account
   number now also finds an active business (new lookup source `MERCHANT_ACCOUNT`), shown by its
   trade name with `account_kind: BUSINESS`. The quote prices it as a `MERCHANT_PAYMENT` (the
   existing FICTIONAL rule: payer pays the fee, the shop receives the full principal) and checks
   again that the business is active and the card open. The order, PIN, passkey, risk and ledger
   path is unchanged. A quote may now name a merchant payment with neither invoice nor location;
   the collections view already lists every completed payment to the business account.
4. **The price follows the payee, in the database.** A trigger on `app.payment_quotes` refuses a
   `MERCHANT_PAYMENT` or `BILL_PAYMENT` to a person and an `INTERNAL_TRANSFER` or
   `GROUP_CONTRIBUTION` to a business, so no code path can price a shop payment as a transfer.
5. **Server flags.** `app.feature_flags` holds `quick_pay_enabled`, `payment_requests_enabled`,
   `qr_receive_enabled`, `proximity_ble_enabled`, `nfc_enabled`. The application role can only read
   them; they change as a deployment step (runbook `docs/runbooks/ap-card-flags.md`). While
   `quick_pay_enabled` is off, `GET /ap-card` answers 403 `PERMISSION_DENIED` with
   `reason: FEATURE_DISABLED` (no new error code) and business codes stop resolving; payments to
   people, orders, receipts and balances are untouched. The apps show only the channels that are on.
6. **Favorites.** `PATCH /v1/favorites/{id}` changes only the personal label. Paying a favorite
   still goes through a new lookup and a new quote, so a changed name or a restricted account is
   seen before the PIN (T05, T06). Favorites stay people; a shop is reached by its code or QR.
7. **Apps.** The customer app gets "Ma carte AP" on the home screen: Pay leads to the existing send
   and scan screens; Receive shows the code of the chosen account (personal or business, named in
   words, not only by color), its status, the receive QR and a share action (name and code only).
   Copy is a long press on the selectable code (no new native dependency). The Business portal
   shows owners and managers a printable poster (name, code, QR) that prints alone.

## Consequences

- Old app versions keep working: the lookup answer only gained `account_kind`, and a business code
  typed into an old app is paid as a merchant payment with the same quote, PIN and receipt screens.
- Rolling back = turning `quick_pay_enabled` off. Nothing is deleted and no balance changes.
- Not covered here: payment requests (PR 26), proximity sessions and QR rendezvous (PR 27),
  Bluetooth (PR 28, closed until physical tests), NFC (closed). The guide's physical-device tests
  (T25-T33) need real phones and are not run in CI.
