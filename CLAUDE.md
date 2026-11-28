# AURELIUS PAY — Project rules for Claude Code

## What this is
A payment app for residents of Cameroon and the diaspora: wallet, send/receive, merchant payments,
bills (rent, health, school, utilities, hotels), payroll, tontines, and cash in/out through agents.
The full specification (French) is `docs/spec/cahier_des_charges_v1.txt` (PDF alongside).
**The spec is the source of truth.** When a task touches a chapter, read that chapter first.
Spec chapters: 4 roles, 5 accounts & account number, 6 PIN/login/recovery, 7 payment flow,
8 business/payroll, 9 bills, 10 tontines, 11 agents, 13 fees/taxes, 15 ledger, 16 risk,
17 data model, 18 API contracts, 19 architecture, 25 test plan, 26 phases, 27 decisions.

## Current stage
Building software against SIMULATED partners only. No real bank, GIMAC, mobile-money, biller,
hotel or tax-authority connection exists. Every simulated connector must show a visible
"SIMULATION" flag and must refuse to start when `APP_ENV=production`.

## Stack (spec ch. 19)
- Monorepo, pnpm workspaces, TypeScript everywhere
- `services/api`: NestJS modular monolith, PostgreSQL (source of truth), Redis for cache/quotas only
- `services/workers`: outbox-driven async jobs (integrations, notifications)
- `apps/customer-mobile`, `apps/agent-mobile`: React Native + Expo
- `apps/business-web`, `apps/operations-web`: Next.js (operations is a separate app, separate sessions)
- `packages/contracts` (OpenAPI + shared types), `packages/ui`, `packages/security`
- `database/migrations`, `tests/financial`, `tests/contracts`, `tests/e2e`, `docs/decisions`, `docs/runbooks`
- Local dev via `docker compose` (Postgres + Redis)

## Non-negotiable money rules (spec ch. 7, 15)
1. **Double-entry ledger is the only authority on balances.** Every journal transaction has ≥2 lines;
   debits = credits per currency, enforced in the database (constraint/trigger or controlled posting function),
   not only in app code. Business modules call the Ledger service; they never write balances themselves.
2. **Integers only.** Amounts are BIGINT minor units + currency code. XAF has 0 decimals (10000 = 10 000 FCFA).
   JSON carries amounts as strings. Never use floating point for money.
3. **No check-then-debit.** Availability and limits are checked and consumed in the same DB transaction
   (deterministic row locking or SERIALIZABLE with retry). Two concurrent 8 000 debits on 10 000 must not both succeed.
4. **No negative customer balances.** No UPDATE/DELETE on journal entries for the app DB role; corrections are new linked entries.
5. **Idempotency-Key required** on every financial create. Same key + different body → `IDEMPOTENCY_CONFLICT`.
6. **Server computes fees, taxes and totals.** Never trust a total or a "PIN ok" boolean from the client.
7. Missing fee/tax config is an error, never silently zero.

## Security rules (spec ch. 6, 16)
- No SMS/USSD required for signup, login or recovery. Login = passkey/WebAuthn (server verifies the challenge).
- 6-digit PIN required for **every** customer-initiated debit. Login biometrics never replace it.
- PIN stored only as a slow salted verifier (argon2id) + server-side pepper from a secret manager. Never logged,
  never in URLs, never in analytics, never kept in the app after use. Reject trivial/common PINs.
- Payment authorization = single-use challenge bound to order, beneficiary, amount, fees, taxes, currency,
  quote version and expiry. Changed quote → new quote + new authorization.
- Escalating lockout after 5 PIN failures, not reset by changing IP.
- Permissions checked server-side on every request and every object. Hiding a button is not security.
- Two-person rule: initiator can never approve their own sensitive request (tax rules, limits, adjustments, payroll).
- Secrets never in code or git. Mask PII and secrets in logs.

## Account number (spec ch. 5, DEC-04)
Internal UUID + public number: `AP` + country (2 letters) + 14 crypto-random digits + 2 check digits
(letters→10..35, check = 98 − (n·100 mod 97); full string mod 97 = 1). UNIQUE constraint, retry on collision,
never recycled. Write property tests for this.

## How to work
- Plan first for anything touching money, auth or permissions; show me the plan before coding.
- Work one phase (see `docs/BUILD_PLAN.md`) at a time. Don't start the next phase until the current one's tests pass.
- Write tests with the code. Financial invariants and concurrency tests go in `tests/financial` and must pass before merge.
- Keep OpenAPI in `packages/contracts` in sync with the API; error codes follow spec ch. 18 exactly.
- Never invent a fee, tax rate, KYC limit or regulatory rule. If a value is undecided (spec ch. 27), use a clearly
  labeled placeholder config and log it in `docs/decisions/README.md`.
- UI text: French and English from the start (i18n keys, no hard-coded strings).
- Commit in small steps with clear messages.
