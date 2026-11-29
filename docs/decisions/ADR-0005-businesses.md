# ADR-0005 — Businesses, roles and the Business portal

- Status: accepted (Phase 5 plan approved by Marc, 2026-11-29; device link chosen by Marc the same day)
- Spec: ch. 4 (roles), 8 (organizations, locations, tills), 15 (business liabilities), 17 (data model), 18 (Business routes)

## Decisions

1. **An organization is opened by a verified person.** Only a user whose own account is ACTIVE
   (identity verified) can open one, and becomes its first OWNER. The business verification (KYB)
   is a SIMULATED connector that approves complete submissions and refuses `APP_ENV=production`;
   the organization carries `kyb_simulation: true`. The registration number is unique per country.
2. **Business account.** Once verified, the organization gets its own payment account: a public
   number (same format as people's, DEC-04) and a `BUSINESS_LIABILITY` wallet in the ledger, which
   can never go negative. A payment account has exactly one holder, a person or an organization
   (database constraint), so a person's account list never shows a business account.
3. **Roles.** `OWNER` (everything, including other owners), `MANAGER` (locations, tills, cashiers,
   balance) and `CASHIER` (one location, no balance, no members). Payroll and refund roles arrive
   with their phases. Checked server-side on every request; no membership answers 404 exactly
   like a missing organization, a role without the permission answers 403.
4. **Leaving keeps the history.** A membership is never deleted or edited: revocation fills
   `revoked_at` once (trigger), access ends at once, and the audit trail keeps who granted and who
   revoked. One active membership per person and organization; a role change is a revocation then
   a new grant. The last owner cannot be revoked: a deferred constraint trigger refuses it, and
   membership changes of one organization are serialized by a row lock on the organization, so two
   owners revoking each other at the same moment leave exactly one.
5. **Session audience.** A session is `CUSTOMER` (customer app) or `BUSINESS` (portal). The API
   derives it from the WebAuthn origin it verified, never from a client flag: portal origins are
   `WEBAUTHN_BUSINESS_ORIGINS` (real WebAuthn only; a simulated origin is refused). Customer routes
   refuse Business sessions and Business routes refuse customer sessions (403). Refresh keeps the
   audience.
6. **Device link (Marc's choice).** The customer app, after a fresh passkey check, shows a
   one-time code (10 Crockford base32 characters, 50 bits, 5 minutes, only its hash stored; a new
   code cancels the previous one). The portal redeems it for a short token (5 minutes) whose only
   use is registering the portal's own passkey, from a portal origin; that returns a BUSINESS
   session. The phone's passkey and PIN never leave the phone; the new passkey is listed in the
   holder's devices and can be revoked there.
7. **Portal tokens stay in memory.** `apps/business-web` keeps its access and refresh tokens in
   memory only (no localStorage, no cookie): a reload asks for the passkey again. It calls the API
   through its own origin (`/v1` is proxied by Next.js), so the API needs no CORS, and it sends
   strict security headers (CSP, no framing, no referrer).

## Consequences

- Phase 5 part 2 (invoices, merchant payments) credits these business accounts through the same
  payment engine; part 3 (refunds) debits them with the approving member's own PIN.
- Opening an organization from the internal Operations portal, real KYB and the legal checks on
  registration numbers wait for Phase 8 and DEC-07.
