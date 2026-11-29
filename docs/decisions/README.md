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

Fees and taxes in `tests/financial/src/examples.spec.ts` (100 and 25 FCFA) are the spec's fictional
teaching values from ch. 15, used only in tests. They are not a tariff.

## Architecture decisions

- [ADR-0001 — Ledger design and concurrency control](ADR-0001-ledger.md)
