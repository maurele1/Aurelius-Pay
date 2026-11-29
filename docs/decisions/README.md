# Decision register (spec chapter 27)

Each decision needs an owner, evidence, date and version before it goes live.
Until then the code uses clearly labeled placeholders and the feature stays in simulation.

| ID | Decision | Status | Owner | Date | Notes |
|----|----------|--------|-------|------|-------|
| DEC-01 | Name, brand, domains | Proposed: AURELIUS PAY | Marc Aurèle Yetgang | | Check availability |
| DEC-02 | PIN and attempt policy | Proposed: 6 digits, lockout after 5 | | | Security to validate |
| DEC-03 | Batch payment authorization | Default: PIN per order | | | Batch mandate needs explicit decision |
| DEC-04 | Account number format | Proposed: AP + CC + 14 digits + 2 check | | | Bank routing separate |
| DEC-05 | Operating entity and partner bank | Open | | | Blocks any real money |
| DEC-06 | Authentication and recovery | Proposed: passkeys, no SMS | | | Regulatory validation |
| DEC-07 | KYC levels and limits | Open | | | Per country and role |
| DEC-08 | Fees and agent commissions | Open | | | |
| DEC-09 | Tax rules and collector | Open | | | |
| DEC-10 | Fraud thresholds | Open | | | Calibrate in pilot |
| DEC-11 | First diaspora corridor | Open | | | |
| DEC-12 | Tontine fund custody | Open | | | |
| DEC-13 | Customers without smartphones | Open | | | |
| DEC-14 | Minimum phone/OS versions | Open | | | |
| DEC-15 | Native hotel booking | Open | | | |
| DEC-16 | Hosting and data transfers | Open | | | |
| DEC-17 | Retention and complaints | Open | | | |
| DEC-18 | Continuity and load | Open | | | |
| DEC-19 | Returns and refunds | Open | | | |
| DEC-20 | Additional countries | Open | | | |

## Placeholders currently in code

Values used while a decision is open. Each one is simulation-only and must be replaced before go-live.

| Placeholder | Where | Waiting on | Since |
|-------------|-------|-----------|-------|
| Legal entity `AURELIUS_SIM` | `tests/financial`, future ledger seeding | DEC-05 (operating entity and partner bank) | 2026-11-29 |
| Chart of accounts = the 11 families of spec ch. 15 only, no detailed accounts | `database/migrations/0001_ledger.sql` | Finance and the regulated partner (spec ch. 15) | 2026-11-29 |
| Only XAF in `ledger.currencies` | `database/migrations/0001_ledger.sql` | DEC-11 (first diaspora corridor) | 2026-11-29 |
| PIN lockout: no delay for 4 failures, then 1 min, 5 min, 15 min, 1 h, 1 h; blocked at the 10th until recovery | `services/api/src/access/access.policy.ts` | DEC-02, security team | 2026-11-29 |
| argon2id parameters m = 64 MiB, t = 3, p = 1 | `access.policy.ts` | Security team (spec ch. 6) | 2026-11-29 |
| Local list of common PINs (initial, short) | `services/api/src/access/pin-policy.ts` | Security team | 2026-11-29 |
| Session lengths: access 10 min, refresh 30 days; "recent" passkey check 5 min; signup token 24 h; recovery token 15 min; challenge 5 min | `access.policy.ts` | DEC-06 | 2026-11-29 |
| 10 backup codes of 16 characters; 10 failed recovery attempts per account number per hour | `access.policy.ts` | DEC-06 | 2026-11-29 |
| KYC: SIMULATED connector approving complete submissions (refuses production) | `services/api/src/identity/kyc.connector.ts` | DEC-07 | 2026-11-29 |
| KYC levels and limits: none configured, accounts show `limits.status = NOT_CONFIGURED` | `services/api/src/accounts` | DEC-07 | 2026-11-29 |
| No minimum-age check (age rules are a legal configuration per country) | `services/api/src/identity` | DEC-07, legal | 2026-11-29 |
| Opening country CM only, currency XAF | `services/api/src/accounts/accounts.policy.ts` | DEC-20 | 2026-11-29 |
| Terms version `2026-11-draft` (no real terms yet) | `accounts.policy.ts` | Legal | 2026-11-29 |

## Error codes added to spec ch. 18

Approved by Marc with the Phase 2 plan (2026-11-29): `VALIDATION_FAILED` (400),
`AUTHENTICATION_REQUIRED` (401), `PERMISSION_DENIED` (403), `NOT_FOUND` (404), `CONFLICT` (409),
`RATE_LIMITED` (429), plus `INTERNAL_ERROR` (500) for unexpected failures.

Fees and taxes in `tests/financial/src/examples.spec.ts` (100 and 25 FCFA) are the spec's fictional
teaching values from ch. 15, used only in tests. They are not a tariff.

## Architecture decisions

- [ADR-0001 — Ledger design and concurrency control](ADR-0001-ledger.md)
- [ADR-0002 — Identity, passkeys, PIN and recovery](ADR-0002-identity-access.md)
