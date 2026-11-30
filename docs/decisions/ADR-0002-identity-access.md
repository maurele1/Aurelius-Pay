# ADR-0002 — Identity, passkeys, PIN and recovery

- Status: accepted (Phase 2 plan approved by Marc, 2026-11-29, including the simulated KYC connector
  and the generic error codes)
- Spec: ch. 4 (roles), 5 (signup, account number, lifecycle), 6 (login, PIN, recovery), 17, 18

## Decisions

1. **No SMS, no phone as identifier.** Signup asks for language, country and accepted terms; the
   phone is not collected. Login is a discoverable passkey (WebAuthn, `@simplewebauthn/server`); the
   server issues single-use expiring challenges, consumes them _before_ verification (a failed attempt
   burns the challenge) and verifies origin, RP ID, user verification and signature itself.
2. **Opaque tokens, only digests stored.** Signup (`apreg_`), access (`apacc_`), refresh (`apref_`)
   and recovery (`aprec_`) tokens are 256 random bits; the database keeps SHA-256 digests. Each kind
   is accepted only where its route allows it (`@Access`), and a route without `@Access` is refused.
3. **Refresh rotation with family revocation.** Every refresh rotates both tokens. Presenting an
   already-rotated refresh token revokes the whole family (theft signal) and is audited.
4. **PIN verifier.** `argon2id(HMAC-SHA256(pepper, pin))` with a per-user random salt; the pepper comes
   from `PIN_PEPPER` (secret manager outside local dev) with a `pepper_version` for rotation (the previous pepper is kept until each PIN is re-derived:
   `docs/runbooks/pin-pepper-rotation.md`). Trivial
   and common PINs are refused by rules that need no personal data. The attempt counter is per user and
   checked under a row lock, so neither a new IP nor parallel requests reset or bypass it. Only an
   authenticated holder can attempt a PIN, so nobody can lock someone else's PIN from outside.
   Every change bumps `pin_verifiers.version`; payment proofs (Phase 3) will bind to it.
5. **Recovery.** Ten 80-bit single-use backup codes, shown once, stored as peppered HMACs. A valid code
   opens an `APPROVED` case whose 15-minute token only allows registering a replacement passkey. On
   completion, all other passkeys, sessions and unused codes are revoked, `users.recovered_at` is set
   for the Phase 3 risk policy, and the holder may set a new PIN (forgotten-PIN path). Without a code,
   the case is `REVIEW_REQUIRED` for a human, two-person review (operations portal, Phase 8).
   Answers never reveal whether an account number exists.
6. **Account number** per DEC-04 proposal (`AP` + country + 14 `crypto.randomInt` digits + mod-97
   check digits), property-tested; `UNIQUE` with retry, recorded in the append-only
   `app.account_numbers`, and immutable once assigned.
7. **Lifecycle** of spec ch. 5 enforced by a trigger on `app.payment_accounts`; each change is written
   to the append-only `app.account_status_history`. Activation (number + ledger wallet) happens only
   when identity is verified and the PIN exists, in one transaction.
8. **KYC is SIMULATED** (`SimulatedKycConnector`): approves complete submissions, flags every result
   `simulation: true`, and throws at startup when `APP_ENV=production`. The identity document number is
   never stored in clear (peppered digest + last 4 characters).
9. **Errors.** One envelope `{ error: { code, message, correlation_id } }`. Spec ch. 18 codes plus the
   approved generic ones: `VALIDATION_FAILED`, `AUTHENTICATION_REQUIRED`, `PERMISSION_DENIED`,
   `NOT_FOUND`, `CONFLICT`, `RATE_LIMITED`, and `INTERNAL_ERROR` for 500s. Validation errors list field
   names, never values. Another holder's object is reported exactly like a missing one.

## Not in this phase

`POST /security/pin/verify-transaction` and payment authorization challenges (Phase 3),
`POST /beneficiary-lookups` (Phase 3), business/agent roles (Phases 5–7), human recovery review and
two-person approvals (Phase 8), IP-based rate limiting with Redis.
