# Decision register (spec chapter 27)

Each decision needs an owner, evidence, date and version before it goes live.
Until then the code uses clearly labeled placeholders and the feature stays in simulation.

| ID | Decision | Status | Owner | Date | Notes |
|----|----------|--------|-------|------|-------|
| DEC-01 | Name, brand, domains | Provisional (owner): brand AURELIUS PAY; reserve `aureliuspay.cm` and `aureliuspay.com` if free | Marc Aurèle Yetgang | 2026-12-08 | Subject to domain availability and an OAPI trademark search; legal confirmation pending. Name and domains are configuration (ADR-0026), changeable without code |
| DEC-02 | PIN and attempt policy | Approved by owner: 6 digits, escalating lockout after 5 | Marc Aurèle Yetgang | 2026-12-05 | Independent security review still to confirm |
| DEC-03 | Batch payment authorization | Approved by owner: PIN per order (no batch mandate) | Marc Aurèle Yetgang | 2026-12-05 | A batch mandate would need a new decision |
| DEC-04 | Account number format | Approved by owner: AP + CC + 14 digits + 2 check | Marc Aurèle Yetgang | 2026-12-05 | Bank routing separate |
| DEC-05 | Operating entity and partner bank | Provisional (owner): partnership with a COBAC-licensed bank rather than an own e-money licence first; candidates Afriland First Bank, Ecobank Cameroun, UBA Cameroun, chosen after consulting two or three (API, fees, lead times) | Marc Aurèle Yetgang | 2026-12-08 | Subject to legal confirmation; no bank chosen yet, so still blocks any real money. The bank sits behind a connector (only SIMULATED today), one per country possible (ADR-0026); chosen per country in the operations portal with two people (ADR-0027) |
| DEC-06 | Authentication and recovery | Approved by owner: passkeys, backup codes, no SMS | Marc Aurèle Yetgang | 2026-12-05 | Regulatory validation still to do |
| DEC-07 | KYC levels and limits | Open | | | Per country and role |
| DEC-08 | Fees and agent commissions | Open | | | |
| DEC-09 | Tax rules and collector | Open | | | |
| DEC-10 | Fraud thresholds | Open | | | Calibrate in pilot |
| DEC-11 | First diaspora corridor | Open | | | Plan of 2026-12-08 (5 steps, all SIMULATED until providers are chosen), built as ADR-0028 to ADR-0032: funding methods per country behind connectors, opened by two people; MoMo/Orange and card top-ups with chargebacks; inbound transfers through a corridor partner; diaspora screens. Real providers and the first corridor remain to choose |
| DEC-12 | Tontine fund custody | Open | | | |
| DEC-13 | Customers without smartphones | Open | | | |
| DEC-14 | Minimum phone/OS versions | Open | | | |
| DEC-15 | Native hotel booking | Open | | | |
| DEC-16 | Hosting and data transfers | Provisional (owner): pilot on a major cloud close to Cameroon, e.g. AWS Africa (Cape Town, `af-south-1`) | Marc Aurèle Yetgang | 2026-12-08 | The lawyer must confirm, before production, whether Cameroon's 2024 personal data law requires hosting in the country. Provider and region are deployment settings, never in code (ADR-0026); recorded per country in the operations portal (ADR-0027) |
| DEC-17 | Retention and complaints | Open | | | |
| DEC-18 | Continuity and load | Open | | | |
| DEC-19 | Returns and refunds | Open | | | |
| DEC-20 | Additional countries | Open | | | |

## Product choices confirmed

| Choice | Where | Confirmed by | Date |
|--------|-------|--------------|------|
| Emergency stop roles: FRAUD or FINANCE stops a circuit alone; FINANCE prepares and FRAUD approves its reopening (ADR-0024) | `services/api/src/operations/circuits.service.ts`, `database/migrations/0023_circuit_stops.sql` | Marc | 2026-12-03 |
| Dashboard indicators: cash reduction per calendar month (entries counted once, withdrawals and electronic payments compared with them) and duplicate requests absorbed counted from repeats with the same Idempotency-Key (ADR-0025) | `services/api/src/operations/dashboard.service.ts`, `database/migrations/0024_dashboard_indicators.sql` | Marc | 2026-12-04 |

## Placeholders currently in code

Values used while a decision is open. Each one is simulation-only and must be replaced before go-live.

| Placeholder | Where | Waiting on | Since |
|-------------|-------|-----------|-------|
| Support cases: 5 not closed per person, 30 customer messages per case (product limits, ADR-0023); response times not configured | `services/api/src/support/support.policy.ts` | Marc (product), DEC-17 | 2026-12-03 |
| Dispute response times and recourse wording: not configured, `GET /v1/disputes/categories` reports `response_time.status = NOT_CONFIGURED` (ADR-0022) | `services/api/src/agents/disputes.policy.ts` | DEC-17 (complaints) | 2026-12-03 |
| Payment requests: 20 creation attempts per creator per hour, 3 open per creator and payer, expiry 24 h by default (5 min to 7 days) (ADR-0019) | `services/api/src/payment-requests/payment-requests.policy.ts` | Marc (product) | 2026-12-01 |
| Proximity sessions: 2 min to join and to choose the roles, 5 min after the direction is set to create the order, 30 sessions and 30 join attempts per person per hour (ADR-0020) | `services/api/src/proximity/proximity.policy.ts` | Marc (product) | 2026-12-01 |
| Bluetooth for Nearby: no native module plugged in (`unavailableRadio`), flag `proximity_ble_enabled` off; library to choose with the physical phone tests T25-T28 (ADR-0021) | `apps/customer-mobile/src/lib/radio.ts`, `apps/customer-mobile/src/runtime.ts` | Marc (library choice, phone tests) | 2026-12-01 |
| AP card flags start as: card and pay-by-code on, receive QR on, payment requests on from migration 0019, proximity sessions by QR on from migration 0020, Bluetooth off until physical phone tests, NFC off (ADR-0018). Paying a business by its AP code uses the existing FICTIONAL `MERCHANT_PAYMENT` rule; the guide's 25 FCFA is not coded | `database/migrations/0018_ap_card.sql`, `docs/runbooks/ap-card-flags.md` | Marc (tariff, channel opening) | 2026-12-01 |
| Legal entity `AURELIUS_SIM` | `tests/financial`, future ledger seeding | DEC-05 (operating entity and partner bank) | 2026-11-29 |
| Chart of accounts = the 11 families of spec ch. 15 only, no detailed accounts | `database/migrations/0001_ledger.sql` | Finance and the regulated partner (spec ch. 15) | 2026-11-29 |
| Only XAF in `ledger.currencies`; the apps and portals show any currency with its ISO decimals (a new currency is a migration) | `database/migrations/0001_ledger.sql`, `packages/ui/src/money.ts` | DEC-11 (first diaspora corridor) | 2026-11-29 |
| PIN lockout: no delay for 4 failures, then 1 min, 5 min, 15 min, 1 h, 1 h; blocked at the 10th until recovery | `services/api/src/access/access.policy.ts` | DEC-02, security team | 2026-11-29 |
| argon2id parameters m = 64 MiB, t = 3, p = 1 | `access.policy.ts` | Security team (spec ch. 6) | 2026-11-29 |
| Local list of common PINs (initial, short) | `services/api/src/access/pin-policy.ts` | Security team | 2026-11-29 |
| Session lengths: access 10 min, refresh 30 days; "recent" passkey check 5 min; signup token 24 h; recovery token 15 min; challenge 5 min | `access.policy.ts` | DEC-06 | 2026-11-29 |
| 10 backup codes of 16 characters; 10 failed recovery attempts per account number per hour | `access.policy.ts` | DEC-06 | 2026-11-29 |
| KYC: SIMULATED connector approving complete submissions (refuses production) | `services/api/src/identity/kyc.connector.ts` | DEC-07 | 2026-11-29 |
| KYC levels: none configured, accounts show `limits.status = NOT_CONFIGURED` | `services/api/src/accounts` | DEC-07 | 2026-11-29 |
| **Fictional pricing** (approved by Marc 2026-11-29): fee 1 % of the principal, floor 50, cap 5 000 XAF, rounded down; tax 10 % of the fee, rounded down, collector `FICTIONAL_COLLECTOR`. Rows flagged `placeholder`, ignored in production, the API refuses to start there while one is active, the seed refuses to run there | `database/seeds/placeholder_pricing.sql` | DEC-08 (fees), DEC-09 (taxes and collector) | 2026-11-29 |
| Rounding of fees and taxes: integer arithmetic, rounded down by default (each rule names its rounding) | `services/api/src/payments/pricing.ts` | Finance (spec ch. 13) | 2026-11-29 |
| Payment limits for Cameroon in XAF (key `CM:XAF`): 500 000 per payment, 1 000 000 per day, 3 000 000 per month (total debited, fees and taxes included); not yet per KYC level. Another country has none until decided (ADR-0026) | `services/api/src/payments/payments.policy.ts` | DEC-07 | 2026-11-29 |
| Risk thresholds: step-up (fresh passkey login) when less than 10 % would remain and the debit is at least 20 000, or first payment to a beneficiary from 100 000; review from 50 000 within 24 h of recovery, PIN change or new device; review above 300 000 per hour or 750 000 per 24 h | `payments.policy.ts` | DEC-10 | 2026-11-29 |
| Quote valid 5 min; PIN verification token and payment challenge 2 min; beneficiary lookup 10 min, 30 lookups per user per hour; review hold 72 h, after which an undecided review expires and the funds are released (ADR-0004); Idempotency-Key retaken after 60 s if a call crashed | `payments.policy.ts` | Spec ch. 27 (durations) | 2026-11-29 |
| At most 50 favorites per customer (product choice, not a regulatory value) | `payments.policy.ts` | Product | 2026-11-29 |
| Limit periods, agent point days and tontine dates follow the time zone of the account's (or group's) country in `app.countries`; the journal business date, ledger check, dashboard and revenue follow `app.platform_settings.accounting_time_zone`. Both seeded `Africa/Douala` (ADR-0026) | `database/migrations/0025_countries.sql` | Finance, DEC-20 | 2026-12-08 |
| Customer app passkey: SIMULATED in-app passkey (origin `aurelius-sim://customer-mobile`) until associated domains exist; refused by the app and the API in production | `apps/customer-mobile/src/auth/simulated-passkey.ts`, `services/api/src/config.ts` | DEC-06 | 2026-11-29 |
| Business verification (KYB): SIMULATED connector approving complete submissions (refuses production) | `services/api/src/organizations/kyb.connector.ts` | DEC-07 | 2026-11-29 |
| Device-link code for the Business portal: 10 base32 characters, valid 5 min, then a 5-min registration token | `services/api/src/access/access.policy.ts` | DEC-06, security team | 2026-11-29 |
| Business roles OWNER / MANAGER / CASHIER and their permissions (product choice, ADR-0005) | `services/api/src/organizations/roles.ts` | Product | 2026-11-29 |
| Fictional pricing for `MERCHANT_PAYMENT` and `BILL_PAYMENT` (approved by Marc 2026-11-29): same shape as above (1 %, floor 50, cap 5 000 XAF, tax 10 % of the fee), paid by the payer | `database/seeds/placeholder_pricing.sql` | DEC-08, DEC-09 | 2026-11-29 |
| Billers: five SIMULATED fictional billers and a SIMULATED lookup and confirmation connector (refuse production) | `services/api/src/database/seed-billers.ts`, `services/api/src/invoices/biller.connector.ts`, `services/workers/src/biller-confirmation.ts` | Biller partnerships (spec ch. 9) | 2026-11-29 |
| 30 invoice lookups by reference per user per hour (anti-enumeration) | `services/api/src/invoices/invoices.policy.ts` | Security team | 2026-11-29 |
| Payment request and its link valid 15 min by default, 7 days at most | `invoices.policy.ts` | Product, spec ch. 27 (durations) | 2026-11-29 |
| Payment links signed with HMAC-SHA256 under `PAYMENT_LINK_KEY` (rotation not built yet) | `services/api/src/invoices/payment-links.ts` | Security team | 2026-11-29 |
| QR and link scheme `aurelius:pay?v=1&…`: a technical identifier, never shown to people; kept if the brand changes so printed QR codes keep working (ADR-0026) | `payment-links.ts`, apps | DEC-01 (domain) | 2026-11-29 |
| Brand name: `AURELIUS PAY` by default, set by `BRAND_NAME` (API), `EXPO_PUBLIC_BRAND_NAME` (apps), `NEXT_PUBLIC_BRAND_NAME` (portals); translations use `{{brand}}`; store identifiers by `APP_ID` (ADR-0026) | `services/api/src/config.ts`, `apps/*/src/brand.ts`, `apps/*/app.config.ts` | DEC-01 | 2026-12-08 |
| Refunds return the principal only, free: FICTIONAL rules `FICTIONAL_REFUND_FEE` (0) and `FICTIONAL_TAX_ON_REFUND_FEE` (10 % of a 0 fee) (approved by Marc 2026-11-29, decision 2) | `database/seeds/placeholder_pricing.sql` | DEC-19 (returns and refunds), DEC-09 | 2026-11-29 |
| Refunds above 100 000 XAF need a second approver (approved by Marc 2026-11-29, decision 3); a cashier prepares, only owners and managers approve | `services/api/src/refunds/refunds.policy.ts`, `services/api/src/organizations/roles.ts` | DEC-19, product | 2026-11-29 |
| Refund quote valid 15 min; refund order waits 72 h for approval, then expires | `refunds.policy.ts` | Spec ch. 27 (durations) | 2026-11-29 |
| No risk scoring or business limits on refunds (the refund only returns money to the payer, up to what was paid) | `services/api/src/refunds/refunds.service.ts` | DEC-10, Phase 8 | 2026-11-29 |
| Agent licence: SIMULATED connector granting every verified organization (refuses production); an agent is an organization with a float, its points are its CASH locations (approved by Marc 2026-11-29, Phase 6 decision 1) | `services/api/src/agents/licence.connector.ts` | Regulated partner (spec ch. 11, CEMAC S01 art. 63-66) | 2026-11-29 |
| Agent roles reuse the business roles: OWNER = agent owner, MANAGER = supervisor, CASHIER = operator of one point (ADR-0008) | `services/api/src/organizations/roles.ts` | Product | 2026-11-29 |
| Agent app passkey: SIMULATED in-app passkey (origin `aurelius-sim://agent-mobile`, AGENT sessions) outside production (Phase 6 decision 4) | `services/api/src/config.ts` | DEC-06 | 2026-11-29 |
| Simulated bank: settlement notices signed with HMAC-SHA256 under `SIMULATED_BANK_KEY` (refused in production); the float is credited only on an exact match (Phase 6 decision 2) | `services/api/src/agents/simulated-bank.ts`, `liquidity.service.ts` | DEC-05 (partner bank) | 2026-11-29 |
| Liquidity requests above 1 000 000 XAF need a second owner or supervisor (Phase 6 decision 2) | `services/api/src/agents/agents.policy.ts` | DEC-08, product | 2026-11-29 |
| Cash deposits are free for the customer: FICTIONAL rules `FICTIONAL_CASH_DEPOSIT_FEE` (0) and `FICTIONAL_TAX_ON_CASH_DEPOSIT_FEE` (10 % of a 0 fee) (Phase 6 decision 3) | `database/seeds/placeholder_pricing.sql` | DEC-08, DEC-09 | 2026-11-29 |
| Agent commission on deposits: FICTIONAL 0.5 % of the deposit, cap 2 500 XAF, paid by the platform on its own ledger transaction (Phase 6 decision 3); the API refuses to start in production while a placeholder commission is active | `database/seeds/placeholder_pricing.sql`, `services/api/src/agents/agents.service.ts` | DEC-08 | 2026-11-29 |
| Agent limits for Cameroon in XAF, key `CM:XAF` (Phase 6 decision 6): 500 000 per operation, 5 000 000 per point and day, 2 000 000 per till, 2 000 000 per operator and day. Not regulatory values | `agents.policy.ts` | DEC-07, DEC-08 | 2026-11-29 |
| Till variance above 5 000 XAF either way is reviewed by a second owner or supervisor | `agents.policy.ts` | Product, finance | 2026-11-29 |
| Deposit quote valid 5 min; 60 deposit quotes per operator per hour (each shows a customer's short name) | `agents.policy.ts` | Spec ch. 27 (durations), security team | 2026-11-29 |
| Cash withdrawals: FICTIONAL rules `FICTIONAL_CASH_WITHDRAWAL_FEE` (1 % paid by the customer) and `FICTIONAL_TAX_ON_CASH_WITHDRAWAL_FEE` (10 % of the fee) (Phase 6 decision 3) | `database/seeds/placeholder_pricing.sql` | DEC-08, DEC-09 | 2026-11-29 |
| Agent commission on withdrawals: FICTIONAL 0.5 % of the withdrawal, cap 2 500 XAF, paid by the platform on its own ledger transaction (Phase 6 decision 3) | `database/seeds/placeholder_pricing.sql` | DEC-08 | 2026-11-29 |
| Withdrawal code: 8 digits, valid 10 min before acceptance, 5 attempts per withdrawal, 20 wrong codes per operator and hour; withdrawal quote valid 5 min, 20 quotes per customer and hour (Phase 6 decision 5) | `services/api/src/agents/agents.policy.ts` | Spec ch. 27 (durations), security team | 2026-11-29 |
| A delivery left in progress for 30 min becomes DISPUTED with a case (no refund, no new delivery) | `services/workers/src/cash-timeouts.ts` | Spec ch. 27 (temporisations), operations | 2026-11-29 |
| Customer limits are consumed when a withdrawal reserves its funds and not given back on expiry or cancellation; a risk REVIEW refuses a withdrawal (ADR-0009) | `services/api/src/agents/withdrawals.service.ts` | DEC-07, DEC-10 | 2026-11-29 |
| Dispute categories limited to cash (deposit not credited, cash not received, incorrect amount, uncertain delivery); no resolution delay promised, resolution by operations in Phase 8 | `database/migrations/0009_cash_withdrawals_disputes.sql` | Spec ch. 23, operations | 2026-11-29 |
| Funding providers (MTN MoMo, Orange Money, card, corridor partner): SIMULATED connector, notices signed under `SIMULATED_FUNDING_KEY` (refused in production); the four methods of Cameroon seeded closed (ADR-0028) | `services/api/src/funding/funding.connector.ts`, `database/migrations/0027_funding_methods.sql` | DEC-11 (providers and corridor) | 2026-12-08 |
| Mobile-money top-ups are free for the customer: FICTIONAL rules `FICTIONAL_TOPUP_FEE` (0) and `FICTIONAL_TAX_ON_TOPUP_FEE` (10 % of a 0 fee), to be confirmed by Marc; the operator's own charge is not modelled (ADR-0029) | `database/seeds/placeholder_pricing.sql` | DEC-08, DEC-09, DEC-11 | 2026-12-08 |
| Top-up limits per country and currency, `CM:XAF`: 500 000 XAF per top-up, 1 000 000 XAF per day (account time zone), counted when the request is sent; top-up quote valid 5 min, 20 quotes per customer and hour, at most 3 waiting top-ups per account (ADR-0029) | `services/api/src/funding/topups.policy.ts` | DEC-07 (KYC limits), DEC-11 | 2026-12-08 |
| Card top-ups are free for the customer: FICTIONAL rules `FICTIONAL_CARD_TOPUP_FEE` (0) and `FICTIONAL_TAX_ON_CARD_TOPUP_FEE` (10 % of a 0 fee), to be confirmed by Marc; the acquirer's charge to the platform is not modelled; card top-ups share the mobile-money limits (ADR-0030) | `database/seeds/placeholder_pricing.sql`, `services/api/src/funding/topups.policy.ts` | DEC-07, DEC-08, DEC-09, DEC-11 | 2026-12-08 |
| After a chargeback, the amount not taken back stays a receivable (`CHARGEBACK_DUE`) and the account cannot top up by card until it is settled; how to recover or write it off is for Marc and the risk team (ADR-0030) | `services/api/src/funding/topups.service.ts`, `database/migrations/0029_card_topups.sql` | DEC-10 (risk), DEC-11 | 2026-12-08 |
| Inbound transfers: no Aurelius Pay fee, FICTIONAL rules `FICTIONAL_INBOUND_TRANSFER_FEE` (0) and `FICTIONAL_TAX_ON_INBOUND_TRANSFER_FEE` (10 % of a 0 fee), to be confirmed by Marc; quote valid 15 min; same limit values as top-ups (500 000 per transfer, 1 000 000 per day), counted on inbound transfers; the rate is the partner's declaration, never ours (ADR-0031) | `database/seeds/placeholder_pricing.sql`, `services/api/src/funding/topups.policy.ts` | DEC-07, DEC-08, DEC-09, DEC-11 | 2026-12-08 |
| BEAC monthly report of inbound transfers: operational base (one line per operation, totals per partner and currency pair); its official format is to be checked with the bank partner and compliance (ADR-0031) | `services/api/src/funding/inbound.service.ts` | DEC-05, DEC-11 | 2026-12-08 |
| Notifications: SIMULATED connector (records, sends nothing; refuses production) | `services/workers/src/notification.connector.ts` | DEC-11 (providers) | 2026-11-29 |
| Payroll: FICTIONAL rules `FICTIONAL_PAYROLL_FEE` (100 XAF per paid line, paid by the employer) and `FICTIONAL_TAX_ON_PAYROLL_FEE` (10 % of the fee) (Phase 7 decision 4) | `database/seeds/placeholder_pricing.sql` | DEC-08, DEC-09 | 2026-11-29 |
| Payroll file: at most 500 lines and 1 MB; an approved version stays payable 30 days (Phase 7 plan) | `services/api/src/payroll/payroll.policy.ts` | Product, operations | 2026-11-29 |
| Employer funding only by SIMULATED bank transfer (signed notice, same channel as agent liquidity) (Phase 7 decision 3) | `services/api/src/payroll/funding.service.ts` | DEC-05 (bank partner) | 2026-11-29 |
| Payroll is paid line by line with a PIN per line; no batch mandate (Phase 7 decision 1) | `services/api/src/payroll/payroll.service.ts` | DEC-03 | 2026-11-29 |
| Tontines in DIRECT mode only: each member pays the round's beneficiary, no collective wallet (Phase 7 decision 6) | `database/migrations/0011_tontines.sql`, `services/api/src/groups/` | DEC-12 | 2026-11-29 |
| Tontine contributions: FICTIONAL rules `FICTIONAL_CONTRIBUTION_FEE` (1 %, floor 50, cap 5 000 XAF, paid by the member) and `FICTIONAL_TAX_ON_CONTRIBUTION_FEE` (10 % of the fee) (Phase 7 decision 4) | `database/seeds/placeholder_pricing.sql` | DEC-08, DEC-09 | 2026-11-29 |
| Tontine groups: at most 50 members and 2 responsibles; weekly or monthly; first round within a year; 30 invitations per user and hour (Phase 7 plan) | `services/api/src/groups/groups.policy.ts` | Product | 2026-11-29 |
| Tontine reminder 2 days before the due date; a contribution is LATE the day after it (Phase 7 plan) | `services/workers/src/group-schedules.ts` | Spec ch. 27 (durations), product | 2026-11-29 |
| Tontine rules change only when every active member accepted the new version; during a cycle only the amount and exit terms change (Phase 7 decision 7) | `services/api/src/groups/groups.service.ts` | Product | 2026-11-29 |
| Operations sessions: refresh 15 min (idle limit), no refresh 8 h after login, "recent" passkey check 5 min before preparing or deciding a request (Phase 8 decision 5) | `services/api/src/access/access.policy.ts` | DEC-06, security team | 2026-11-29 |
| Staff enrollment code valid 24 h, once; a two-person request expires after 7 days; at least two active access administrators always remain (Phase 8 plan) | `access.policy.ts`, `services/api/src/operations/operations.policy.ts` | Security team, operations | 2026-11-29 |
| Staff roles SUPPORT / COMPLIANCE / FRAUD / FINANCE / AUDITOR / ACCESS_ADMIN; AUDITOR alone, ACCESS_ADMIN never with FINANCE or FRAUD (ADR-0013) | `services/api/src/operations/staff.ts`, `database/migrations/0012_operations.sql` | Product, security team | 2026-11-29 |
| Staff charter version `staff-charter-draft` (no real internal charter yet) | `services/api/src/operations/staff.ts` | Legal, HR | 2026-11-29 |
| Simulated KYC/KYB verifiers answer PENDING (sent to the queue) for a document or registration number ending in `REVIEW` (ADR-0014) | `services/api/src/identity/kyc.connector.ts`, `services/api/src/organizations/kyb.connector.ts` | DEC-05 (KYC/KYB partner) | 2026-11-29 |
| Queue roles: risk review FRAUD; recovery SUPPORT then COMPLIANCE; KYC and KYB COMPLIANCE; disputes SUPPORT, credits approved by FINANCE; AUDITOR reads all (ADR-0014) | `services/api/src/operations/cases.service.ts`, `database/migrations/0013_ops_queues.sql` | Product, security team | 2026-11-29 |
| Recovery by identity review: one-time case secret, recovery token collected once by the customer, never shown to staff (ADR-0014) | `services/api/src/access/recovery.service.ts` | Security team | 2026-11-29 |
| Dispute credit from `LOSSES_AND_RETURNS`, at most the disputed amount (else the agent operation's principal), one credit per dispute (ADR-0014) | `database/migrations/0013_ops_queues.sql`, `cases.service.ts` | Finance | 2026-11-29 |
| Fee rule change approved by another FINANCE member, tax rule change prepared by FINANCE and approved by COMPLIANCE; rules made outside production are placeholders (ADR-0015) | `services/api/src/operations/operations.service.ts`, `finance.service.ts` | Finance, compliance | 2026-11-29 |
| Daily ledger check at 00:30 in the accounting time zone (`Africa/Douala` today), reconciliation items due 2 days after opening (Phase 8 decision 6) | `services/api/src/operations/operations.policy.ts`, `services/workers/src/ledger-check.ts` | Finance | 2026-11-29 |
| Adjustment clearing accounts `SUSPENSE:ADJUSTMENT` and `LOSSES_AND_RETURNS:ADJUSTMENT` may go negative; customer wallets never (Phase 8 decision 7) | `services/api/src/operations/finance.service.ts` | Finance | 2026-11-29 |
| Audit trail: 100 rows per page, CSV export at most 10 000 rows (ADR-0015) | `services/api/src/operations/operations.policy.ts` | Audit, security team | 2026-11-29 |
| Public endpoints: 30 calls per minute per client per endpoint; identity-review recovery: 3 cases per account number per day; client address from `TRUST_PROXY_HOPS` proxies (Phase 9, security review H-2) | `services/api/src/config.ts`, `services/api/src/access/access.policy.ts` | DEC-06, security team | 2026-11-30 |
| Security notices to the holder carry a code only (no amount, no name); delivery waits for the notification provider (Phase 9, H-1) | `database/migrations/0015_hardening.sql` | DEC-11, security team | 2026-11-30 |
| Verified-link domain `APP_LINK_DOMAIN` (universal links, App Links, passkey credentials) is a build setting with no value yet; production builds refuse to start without it. Link paths `/pay` (customer) and `/agent` (agent) (security review L-2) | `apps/customer-mobile/app.config.ts`, `apps/agent-mobile/app.config.ts` | DEC-01 (domain), DEC-06 | 2026-11-30 |
| Retention matrix: only 10 years for identity and transactions (CEMAC art. 50, from the spec); every other family to decide; no automatic deletion (ADR-0016) | `services/api/src/privacy/privacy.policy.ts`, `docs/data-retention.md` | DEC-17 | 2026-11-30 |
| Closure needs an empty account (the customer empties it first); at most 3 open data-rights requests per person (ADR-0016) | `services/api/src/privacy/` | DEC-05, DEC-17 | 2026-11-30 |
| A biller has 24 hours to confirm a paid bill, then finance gets a reconciliation item due within 2 days (ADR-0017) | `services/workers/src/biller-confirmation.ts` | Biller contracts (lot L06) | 2026-11-30 |
| Revenue view: partner and hosting costs shown as not tracked until they are posted to the ledger (ADR-0017) | `services/api/src/operations/revenue.service.ts` | Finance | 2026-11-30 |
| No minimum-age check (age rules are a legal configuration per country) | `services/api/src/identity` | DEC-07, legal | 2026-11-29 |
| Opening countries in the table `app.countries`, changed only by a reviewed migration: Cameroon only (XAF, `Africa/Douala`); home country CM in `app.platform_settings`. Adding a country adds no fee, tax, limit or KYC value (ADR-0026) | `database/migrations/0025_countries.sql` | DEC-20 | 2026-12-08 |
| Terms version `2026-11-draft` (no real terms yet) | `accounts.policy.ts` | Legal | 2026-11-29 |

## Error codes added to spec ch. 18

Approved by Marc with the Phase 2 plan (2026-11-29): `VALIDATION_FAILED` (400),
`AUTHENTICATION_REQUIRED` (401), `PERMISSION_DENIED` (403), `NOT_FOUND` (404), `CONFLICT` (409),
`RATE_LIMITED` (429), plus `INTERNAL_ERROR` (500) for unexpected failures.

Approved by Marc with the Phase 3 plan (2026-11-29): `PRICING_NOT_CONFIGURED` (422) when no
approved fee rule, no tax rule, or no limit applies to an operation (never priced at zero by default).

Fees and taxes in `tests/financial/src/examples.spec.ts` (100 and 25 FCFA) are the spec's fictional
teaching values from ch. 15, used only in tests. They are not a tariff.

## Architecture decisions

- [ADR-0001 — Ledger design and concurrency control](ADR-0001-ledger.md)
- [ADR-0002 — Identity, passkeys, PIN and recovery](ADR-0002-identity-access.md)
- [ADR-0003 — Quotes, pricing rules, payment authorization](ADR-0003-payments.md)
- [ADR-0004 — Phase 3 review fixes and the API of the customer app](ADR-0004-customer-app-api.md)
- [ADR-0005 — Businesses, roles and the Business portal](ADR-0005-businesses.md)
- [ADR-0006 — Invoices, SIMULATED billers, payment requests, links and QR](ADR-0006-invoices.md)
- [ADR-0007 — Refunds](ADR-0007-refunds.md)
- [ADR-0008 — Agents, liquidity, tills and cash deposits](ADR-0008-agents.md)
- [ADR-0009 — Cash withdrawals, uncertain delivery and disputes](ADR-0009-withdrawals-disputes.md)
- [ADR-0010 — The agent app and the customer's cash screens](ADR-0010-agent-app.md)
- [ADR-0011 — Employer funding and payroll](ADR-0011-payroll.md)
- [ADR-0012 — Rotating tontines (DIRECT mode)](ADR-0012-tontines.md)
- [ADR-0013 — Operations staff, access and the operations portal](ADR-0013-operations-access.md)
- [ADR-0014 — Operations work queues](ADR-0014-ops-queues.md)
- [ADR-0015 — Fee and tax rules, daily ledger check, reconciliation and audit](ADR-0015-ops-finance.md)
- [ADR-0016 — Account closure and data rights](ADR-0016-closure-data-rights.md)
- [ADR-0017 — Revenue view and the last acceptance gaps](ADR-0017-revenue-and-acceptance-gaps.md)
- [ADR-0018 — The AP card: one entry point over the existing account](ADR-0018-ap-card.md)
- [ADR-0019 — Payment requests of the AP card](ADR-0019-payment-requests.md)
- [ADR-0020 — Proximity sessions and QR rendezvous of the AP card](ADR-0020-proximity-sessions.md)
- [ADR-0021 — Bluetooth for the AP card's "Nearby"](ADR-0021-proximity-bluetooth.md)
- [ADR-0022 — Disputes about payments and compromised accounts](ADR-0022-payment-disputes.md)
- [ADR-0023 — Support cases from any operation](ADR-0023-support-cases.md)
- [ADR-0024 — Emergency stop per circuit](ADR-0024-circuit-stops.md)
- [ADR-0025 — Business and security dashboard](ADR-0025-dashboard.md)
- [ADR-0026 — Names, partners, hosting and countries are configuration](ADR-0026-configurable-names-and-countries.md)
- [ADR-0027 — Countries, partner bank, domain and hosting from the operations portal](ADR-0027-country-settings-in-the-portal.md)
- [ADR-0028 — Funding methods per country (diaspora plan, step 1)](ADR-0028-funding-methods.md)
- [ADR-0029 — Top-up by MTN MoMo and Orange Money (diaspora plan, step 2)](ADR-0029-mobile-money-topup.md)
- [ADR-0030 — Top-up by card and chargebacks (diaspora plan, step 3)](ADR-0030-card-topup-and-chargebacks.md)
- [ADR-0031 — Inbound transfers through a corridor partner (diaspora plan, step 4)](ADR-0031-inbound-transfers-corridor-partner.md)
- [ADR-0032 — Diaspora screens and history (diaspora plan, step 5)](ADR-0032-diaspora-screens.md)
