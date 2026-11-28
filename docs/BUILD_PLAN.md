# AURELIUS PAY — Build plan for Claude Code

Paste one prompt at a time into Claude Code (run `claude` in the project folder).
Start each money/security phase in **plan mode** (press Shift+Tab until it shows "plan mode"),
read the plan, then approve. After each phase: run the tests yourself, then commit.

Phases follow spec chapter 26 (L01–L05). L06–L08 need real partners and licences, so they come later.

---

## Phase 0 — Skeleton (½ day)
```
Read CLAUDE.md and spec chapter 19. Set up the pnpm monorepo with the folder structure from chapter 19,
TypeScript strict mode, ESLint + Prettier, a docker-compose.yml with PostgreSQL and Redis, a NestJS app in
services/api with a /v1/health route, and a GitHub Actions CI workflow that runs lint and tests.
Add a README explaining how to start everything locally. Don't build features yet.
```

## Phase 1 — Ledger first (L02 core) — the most important phase
```
Read spec chapters 15 and 17. In plan mode, design the Ledger module: LedgerAccount, JournalTransaction,
JournalEntry, Wallet balance projection, FundsHold. Enforce balanced transactions in PostgreSQL itself,
remove UPDATE/DELETE on entries for the app role, store BIGINT minor units. Expose a LedgerService with
post(), hold(), releaseHold(), captureHold(). Then write tests in tests/financial for: balanced entries,
no negative balance, examples A–E from chapter 15, and a concurrency test where 20 parallel 8 000 XAF debits
hit a 10 000 XAF wallet and exactly one succeeds.
```

## Phase 2 — Identity, accounts, PIN, passkeys (L01)
```
Read spec chapters 4, 5 and 6. Build Identity, Access, Accounts modules: registration flow with account
lifecycle states, public account number generator with mod-97 check digits (property tests), passkey
login with WebAuthn (@simplewebauthn/server), sessions with refresh-token rotation, device list and
revocation. PIN: 6 digits, argon2id + pepper from env/secret manager, reject trivial and common PINs,
escalating lockout after 5 failures. Recovery via one-time backup codes. Role-based and per-object
permission guards. No SMS anywhere. Tests for every rule.
```

## Phase 3 — Quotes, fees, taxes, payment orders (L02)
```
Read spec chapters 7, 13, 14 and 18. Build Quotes, Fees, Taxes, Authorizations, Risk (simple rules
engine with Allow/StepUp/Review/Deny), Payments and Idempotency. Flow: POST /payment-quotes →
POST /payment-orders → POST /payment-orders/{id}/authorizations with a single-use challenge bound to
the quote hash + PIN verification token. Internal transfer posts debit, credit, fee and tax in one DB
transaction. Fee and tax rules are versioned config with effective dates; missing config = error.
Use the exact error codes from chapter 18. Add the outbox table for notifications. Generate OpenAPI into
packages/contracts. Contract tests + financial tests.
```

## Phase 4 — Customer mobile app (L03)
```
Read spec chapters 3, 5, 6, 7. Build apps/customer-mobile with Expo + TypeScript: language choice
(FR/EN), signup, passkey login, PIN creation/confirmation, home (available balance, holds, hide-balance,
Send / Pay / Receive / Deposit / Withdraw), receive screen with account number + QR, send flow
(favorite / account number / QR scan → quote → review → PIN → status → receipt), history with filters
and receipt. Every screen has loading, empty, error, access-denied and offline states. Store tokens in
expo-secure-store. Never keep the PIN in memory after submit.
```

## Phase 5 — Bills and merchants (L03)
```
Read spec chapters 8 (merchant part) and 9. Build Invoices and Business modules: billers directory,
invoice lookup by reference, partial payment rules, paying someone else's bill without seeing private
details, merchant locations and tills, static QR, signed expiring payment links, refunds capped at the
refundable amount. Billers are SIMULATED adapters with a visible flag. Start apps/business-web (Next.js).
```

## Phase 6 — Agents and cash (L04)
```
Read spec chapters 11 and 14. Build CashAgents: agent points, tills (open/count/close), deposit and
withdrawal quotes, cash operations with accept → delivery-start → delivery-confirm, liquidity requests,
and CASH_DELIVERY_UNCERTAIN handling that opens a dispute instead of re-paying. Ledger postings per
examples B and C. Build apps/agent-mobile with separate permissions from the customer app.
```

## Phase 7 — Payroll and tontines (L05)
```
Read spec chapters 8 (payroll) and 10. Build Payroll: secure CSV import with template, validation of
duplicates/inactive accounts/currency/already-paid references, preparer ≠ approver, immutable approved
versions, per-item results, never re-run a partially successful batch. Build Groups: rules with versions,
member consent, contribution schedules, distributions with approvals. Both reuse the Payments service —
no second balance engine.
```

## Phase 8 — Operations portal and reconciliation
```
Read spec chapters 4, 15, 21, 23. Build apps/operations-web as a separate app with its own sessions:
KYC queue, risk review queue, disputes, reconciliation items, audit log viewer, fee/tax rule editor
with two-person approval. Daily balance-projection rebuild check against the ledger.
```

## Phase 9 — Hardening
```
Review the whole codebase against OWASP ASVS and MASVS (spec ch. 16 and 25). List every finding with
severity, fix critical and high ones, and write the results to docs/security-review.md.
Then run the full acceptance checklist from spec chapter 25 and report what passes and what is missing.
```

---

## Tips
- Use `/clear` between phases so each starts fresh; CLAUDE.md is re-read automatically.
- If Claude invents a fee, tax or limit, stop it: those come from spec ch. 27 decisions, not from code.
- Ask "run the financial tests and show me the output" before you accept any money-related change.
