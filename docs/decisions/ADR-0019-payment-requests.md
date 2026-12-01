# ADR-0019 — Payment requests of the AP card

- Status: accepted (part of the AP card plan approved by Marc, 2026-12-01). Decision 3 of that plan
  ("reuse the invoice engine") is implemented differently, see "Why not the invoice table".
- Source: guide "Intégrer la carte AP" v1.1 p. 10, 14-17; spec ch. 7, 16, 18

## Decisions

1. **What a request is.** `app.payment_requests`: who asked (the session's user), the account to
   credit (their own, or a business where they are OWNER, MANAGER or CASHIER, checked by the
   server), one targeted payer (a personal account, given by AP code), an exact amount in minor
   units, a currency, an optional short reason, an expiry (24 h by default, 5 min to 7 days).
   Status `OPEN → PAID | DECLINED | CANCELLED`; `EXPIRED` is computed from the expiry. The
   request's status is separate from the payment's status.
2. **Opening never debits.** The payer opens a request with `POST /v1/beneficiary-lookups
{ payment_request_id }`: it names who asks and fixes the amount. Payment then goes through the
   unchanged quote, order, PIN, passkey, risk and ledger path. The quote and the order carry
   `payment_request_id` (bound by the quote hash). A request to a business is priced as a
   `MERCHANT_PAYMENT`, to a person as an `INTERNAL_TRANSFER` (existing fictional rules).
3. **Paid at most once (T19, T20).** At authorization the request is locked after the order and
   before the accounts, and must be open, not expired and not being paid by another order. The
   database checks it again: the order must copy its quote's request and match its payer, payee,
   amount and currency; one completed order per request (unique index); the request turns PAID
   only in the transaction of the ledger posting, or the whole posting is rolled back. A payment
   held for a risk review was authorized in time and may complete after the request's expiry.
4. **Declining or cancelling never erases a payment.** The payer declines, the creator cancels,
   only while the request is open and no payment of it is engaged (also enforced by a trigger).
   Requests are immutable otherwise and never deleted.
5. **Spam.** Every creation attempt counts against 20 per creator per hour (so the route cannot
   probe AP codes), at most 3 open requests per creator and payer. The payer can block the
   creator and report the request (`decline { block, report }`); a blocked creator, an unknown
   code, the creator's own code or an unusable account all get the same 422
   `BENEFICIARY_UNAVAILABLE`. Reports are kept in `app.payment_request_blocks` and the audit log.
6. **Visibility (T21).** Only the creator and the targeted payer read a request; anyone else gets 404. The payer sees the verified short name of who asks and a masked number; the creator sees
   whom they asked. Notifications carry no amount and no name.
7. **Flag.** `payment_requests_enabled` gates creation and opening; it is turned on by migration
   0019 for the simulation. Turning it off leaves existing requests readable and payments
   untouched.
8. **No new error code.** Refusals use `CONFLICT` with `reason: REQUEST_NOT_PAYABLE` (and
   `request_status`) or `PAYMENT_IN_PROGRESS`, `RATE_LIMITED`, `BENEFICIARY_UNAVAILABLE`,
   `ACCOUNT_RESTRICTED`, `PERMISSION_DENIED` with `reason: FEATURE_DISABLED`.

## Why not the invoice table

The plan proposed a new invoice kind `REQUEST`. On a closer look, `app.invoices` is built around an
issuing organization (`issuer_organization_id NOT NULL`, references unique per issuer, location
and biller rules, private details, collections and finance views). A request from a person, with
a targeted payer and a decline, would have loosened most of those rules for every bill and sale.
A separate table keeps the same guarantees (immutable amount, a locked check at authorization, a
database check at completion, one payment) with the pattern already used for tontine
contributions, and leaves bills and sales untouched. Shops keep their existing payment links for
untargeted sales.

## Consequences

- Customer app: "Mes demandes de paiement" on the AP card, a create form (from Receive, for the
  chosen account), an inbox (received/sent), a detail screen to pay (amount fixed, usual review and
  PIN), decline, block and report, or cancel.
- Placeholders logged in `docs/decisions/README.md`: 20 attempts per hour, 3 open per pair, 24 h
  default expiry, 7 days maximum.
