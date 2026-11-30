# Acceptance checklist — spec ch. 25

- Date: 2026-11-30. Code at `main` after Phase 9 part 1 (security review); TC-G05 updated with
  PR 23 (account closure and data rights); A03, D04, E06, E09 and F07 with PR 24.
- Each scenario of spec ch. 25 gets one status, with the tests that prove it or what is
  missing. Test paths are relative to `tests/` unless they start with `apps/` or `services/`.
- Run everything with `pnpm -r --no-bail test` (needs `TEST_DATABASE_URL`).

Statuses:

| Status      | Meaning                                                                            |
| ----------- | ---------------------------------------------------------------------------------- |
| **Pass**    | An automated test proves the expected result.                                      |
| **Partial** | Tested in part. The missing part is named.                                         |
| **Missing** | Nothing proves it yet.                                                             |
| **Human**   | Needs a human acceptance test or real infrastructure; it cannot be automated here. |
| **N/A yet** | The feature or partner does not exist at the simulation stage.                     |

The spec itself says: "ce document ne constitue pas la preuve qu'une application a déjà passé
ces essais". This table is the evidence we have so far, not a sign-off.

## Summary

| Group                                     | Pass   | Partial | Missing | Human | N/A yet |
| ----------------------------------------- | ------ | ------- | ------- | ----- | ------- |
| A — identity and authorizations (12)      | 12     | 0       | 0       | 0     | 0       |
| B — money, concurrency and providers (12) | 9      | 1       | 0       | 0     | 2       |
| C — agents and cash (10)                  | 10     | 0       | 0       | 0     | 0       |
| D — business services and groups (12)     | 11     | 0       | 0       | 0     | 1       |
| E — taxes (10)                            | 7      | 2       | 0       | 0     | 1       |
| F — fraud and internal controls (10)      | 7      | 1       | 0       | 1     | 1       |
| G — service quality and data (6)          | 0      | 3       | 0       | 3     | 0       |
| **Total (72)**                            | **56** | **7**   | **0**   | **4** | **5**   |

## A — Identity and authorizations

| ID     | Scenario                                          | Status | Evidence or gap                                                                                                                                                                                               |
| ------ | ------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-A01 | Signup, login, recovery without SMS               | Pass   | `e2e/signup` "needs no phone number"; `e2e/passkeys`; `e2e/recovery`; `e2e/contract` (no route takes a phone number or SMS code)                                                                              |
| TC-A02 | Concurrent numbers, phone change                  | Pass   | `e2e/acceptance` TC-A02 (8 at once, number kept after recovery); `e2e/signup` "unique and recorded forever"; `services/api/src/accounts/account-number.spec.ts`                                               |
| TC-A03 | Account of another organization                   | Pass   | Refused: `e2e/business` "another organization looks exactly like a missing one", `e2e/permissions`. Each refusal records an `ORG_ACCESS_REFUSED` security event (same 404 for the caller), also tested there. |
| TC-A04 | Wrong PIN from several devices or addresses       | Pass   | `e2e/pin` "not reset by changing IP", "parallel wrong guesses cannot get past the counter"                                                                                                                    |
| TC-A05 | Reused authorization                              | Pass   | `e2e/payments-security` "a proof is single use"; `financial/payments` "racing authorizations … exactly one"                                                                                                   |
| TC-A06 | Biometric login, then payment without PIN         | Pass   | `e2e/payments-security` "a wrong PIN gives no proof"; there is no payment without a PIN proof                                                                                                                 |
| TC-A07 | Beneficiary or amount changed after authorization | Pass   | `e2e/payments-security` "a proof is bound to its order", "one order per quote"; `financial/payments` "QUOTE_CHANGED"                                                                                          |
| TC-A08 | Lost phone, validated recovery                    | Pass   | `e2e/recovery` "old keys and sessions are revoked"; `services/api/src/payments/risk.spec.ts` "large debits right after a security change"; notice to the holder `e2e/hardening`                               |
| TC-A09 | Compromised email only                            | Pass   | No email channel can log in or recover (`e2e/contract`); recovery needs a backup code or a two-person identity review (`e2e/queues`)                                                                          |
| TC-A10 | New device without current proof                  | Pass   | `e2e/passkeys` "adding a second passkey needs a recent passkey check"                                                                                                                                         |
| TC-A11 | Stolen session token without transaction proof    | Pass   | `e2e/payments-security` "the passkey must sign this challenge, with this device"                                                                                                                              |
| TC-A12 | Restricted account debit                          | Pass   | `e2e/payments-security` "a restricted payer account is refused"; `e2e/acceptance` TC-A12 (history still readable)                                                                                             |

## B — Money, concurrency and providers

| ID     | Scenario                                  | Status  | Evidence or gap                                                                                                                                                                             |
| ------ | ----------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-B01 | Transfer with fees and taxes              | Pass    | `financial/examples` A; `e2e/payments`                                                                                                                                                      |
| TC-B02 | Two 8 000 debits on 10 000                | Pass    | `financial/concurrency`, `financial/payments`                                                                                                                                               |
| TC-B03 | Same intent ten times, same key           | Pass    | `financial/payments` "same Idempotency-Key sent many times at once"; `financial/idempotency`                                                                                                |
| TC-B04 | Same key, another amount                  | Pass    | `financial/idempotency`; `e2e/payments-security` "same key with another body is a conflict"                                                                                                 |
| TC-B05 | Silent provider after submission          | Pass    | `financial/invoices` "a silent biller leaves the bill pending … nothing is paid again" (simulated biller)                                                                                   |
| TC-B06 | Repeated and reordered webhooks           | Partial | Repeated: `financial/agents` "credits a settlement once, even when the bank sends it twice at once"; `financial/withdrawals`. Missing: notices arriving out of order (no real partner yet). |
| TC-B07 | Quote expiry after an external commitment | N/A yet | No external commitment exists (no real bank or GIMAC). Quote expiry itself: `e2e/payments-security`                                                                                         |
| TC-B08 | Concurrent partial refunds                | Pass    | `financial/refunds` (TC-B08)                                                                                                                                                                |
| TC-B09 | Card chargeback after spending            | N/A yet | No card funding at this stage                                                                                                                                                               |
| TC-B10 | Two currencies or a wrong entity          | Pass    | `financial/invariants` "a line whose currency differs from its account", unbalanced per currency                                                                                            |
| TC-B11 | Error between debit and credit            | Pass    | `financial/invariants` "unbalanced transaction … at COMMIT"; `financial/payments` "a failed authorization leaves no financial effect"                                                       |
| TC-B12 | Notification fails after a final payment  | Pass    | `e2e/outbox` "a failed delivery is retried later and never touches the payment"                                                                                                             |

## C — Agents and cash

| ID     | Scenario                             | Status | Evidence or gap                                                                                                                                                     |
| ------ | ------------------------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-C01 | Deposit without float                | Pass   | `e2e/agents` (TC-C01); `financial/agents`                                                                                                                           |
| TC-C02 | Agent without enough cash            | Pass   | `e2e/withdrawals` (TC-C02)                                                                                                                                          |
| TC-C03 | Replayed, expired or foreign QR      | Pass   | `e2e/withdrawals` (TC-C03); `financial/withdrawals`                                                                                                                 |
| TC-C04 | Cut during cash delivery             | Pass   | `e2e/withdrawals` (TC-C04)                                                                                                                                          |
| TC-C05 | Deposit not credited, disputed       | Pass   | `e2e/withdrawals` (TC-C05); `e2e/queues` dispute credit                                                                                                             |
| TC-C06 | Agent top-up only announced          | Pass   | `financial/agents` (TC-C06); `e2e/agents` "credits the float only on a verified settlement"                                                                         |
| TC-C07 | Deposit to a beneficiary             | Pass   | `e2e/agents` (TC-C07)                                                                                                                                               |
| TC-C08 | Phone back after network loss        | Pass   | `e2e/agents`, `e2e/withdrawals`, `financial/agents` (TC-C08)                                                                                                        |
| TC-C09 | Printed QR used alone to withdraw    | Pass   | `e2e/withdrawals` (TC-C09)                                                                                                                                          |
| TC-C10 | Agent or support looking for the PIN | Pass   | `e2e/withdrawals` (TC-C10); `e2e/pin` and `e2e/payments-security` "the PIN never appears in responses, logs or stored rows"; the operations portal has no PIN field |

## D — Business services and groups

| ID     | Scenario                               | Status  | Evidence or gap                                                                                                                                                                                                                        |
| ------ | -------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-D01 | Two payers, one bill payable once      | Pass    | `financial/invoices` (TC-D01)                                                                                                                                                                                                          |
| TC-D02 | Third party pays a hospital bill       | Pass    | `e2e/invoices` (TC-D02)                                                                                                                                                                                                                |
| TC-D03 | Same rent month paid twice             | Pass    | `e2e/invoices` (TC-D03): the second payment is refused by its reference, so no excess arises                                                                                                                                           |
| TC-D04 | Paid but not confirmed by the provider | Pass    | `e2e/invoices` "the biller confirmation is a separate state"; `financial/invoices` "a silent biller…": past the deadline, one `BILLER_UNCONFIRMED` reconciliation item for finance, never a second one, nothing paid again (ADR-0017). |
| TC-D05 | Hotel room unavailable                 | N/A yet | No hotel connector yet                                                                                                                                                                                                                 |
| TC-D06 | Payroll re-run after partial success   | Pass    | `e2e/payroll`, `financial/payroll` (TC-D06)                                                                                                                                                                                            |
| TC-D07 | Approved batch modified                | Pass    | `e2e/payroll` (TC-D07)                                                                                                                                                                                                                 |
| TC-D08 | Recurring due date without mandate     | Pass    | `e2e/groups` "reminds and marks late, and never debits anyone"                                                                                                                                                                         |
| TC-D09 | Tontine manager debiting a member      | Pass    | `e2e/groups` (TC-D09); `financial/groups`                                                                                                                                                                                              |
| TC-D10 | Beneficiary swap in a group            | Pass    | `e2e/groups` (TC-D10)                                                                                                                                                                                                                  |
| TC-D11 | Cashier reading salaries               | Pass    | `e2e/payroll` (TC-D11)                                                                                                                                                                                                                 |
| TC-D12 | Net salary to a payment account        | Pass    | `e2e/payroll`, `financial/payroll` (TC-D12)                                                                                                                                                                                            |

## E — Taxes

| ID     | Scenario                                | Status  | Evidence or gap                                                                                                                                                                                                                                                 |
| ------ | --------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-E01 | Exempt from one component only          | Partial | `services/api/src/payments/pricing.spec.ts` "keeps each tax on its own base", thresholds. Missing: no exemption rule exists; it waits for the tax decisions (DEC).                                                                                              |
| TC-E02 | New rule at its effective date          | Pass    | `financial/payments` "a rule change between quote and authorization gives QUOTE_CHANGED"; `e2e/finance` "the old one ends then"                                                                                                                                 |
| TC-E03 | Rounding at boundaries                  | Pass    | `services/api/src/payments/pricing.spec.ts` "rounds as documented", "within one minor unit". The approved reference cases do not exist yet.                                                                                                                     |
| TC-E04 | Tax already collected by a partner      | N/A yet | No partner collects tax yet                                                                                                                                                                                                                                     |
| TC-E05 | Refund with a non-refundable tax        | Pass    | `e2e/refunds`, `financial/refunds` (TC-E05)                                                                                                                                                                                                                     |
| TC-E06 | Login from abroad, local account        | Pass    | `e2e/jurisdiction`: a call from a Paris address with French headers gets the same Cameroonian fee rule and taxes as one from Douala (the API trusts the forwarded address in this test).                                                                        |
| TC-E07 | Period declaration and remittance       | Partial | Remittance posting: `financial/examples` E. Missing: period declaration and the link to the remittance proof.                                                                                                                                                   |
| TC-E08 | Failed payment before the taxable event | Pass    | `financial/payments` "a failed authorization leaves no financial effect"                                                                                                                                                                                        |
| TC-E09 | Revenue dashboard                       | Pass    | `e2e/revenue` (fees only; taxes collected and paid, customer and agent funds shown apart; commissions subtracted; FINANCE and AUDITOR only; period 1 to 366 real days); `apps/operations-web` finance test (ADR-0017). Variable costs are shown as not tracked. |
| TC-E10 | Tax modifier approving their own rule   | Pass    | `e2e/finance` "a tax change is approved by compliance, not finance"; `financial/payments` "needs two different people"                                                                                                                                          |

## F — Fraud and internal controls

| ID     | Scenario                                          | Status  | Evidence or gap                                                                                                                                                                                                                                                                    |
| ------ | ------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-F01 | New beneficiary gets almost the whole balance     | Pass    | `e2e/payments-security` "nearly emptying the account needs a fresh passkey login"; `risk.spec.ts`                                                                                                                                                                                  |
| TC-F02 | Draining by many small payments                   | Pass    | `services/api/src/payments/risk.spec.ts` "cumulative velocity"                                                                                                                                                                                                                     |
| TC-F03 | Ordinary purchase from a small balance            | Partial | `risk.spec.ts` "not for small accounts". Missing: false positives are not measured (needs real traffic).                                                                                                                                                                           |
| TC-F04 | Large payment right after recovery                | Pass    | `risk.spec.ts` "large debits right after a security change" (recovery counts); `e2e/payments-security` after a new device                                                                                                                                                          |
| TC-F05 | Agent phone compromised or revoked                | Pass    | `e2e/agents`, `e2e/withdrawals` (TC-F05)                                                                                                                                                                                                                                           |
| TC-F06 | Direct balance adjustment by an unauthorized role | Pass    | `financial/finance` "suspense and losses accounts never move without an approved request"; `financial/invariants`                                                                                                                                                                  |
| TC-F07 | Logs, exports and error reports inspected         | Pass    | `e2e/log-scan`: the real API and worker output, captured during sign-up, login, payment, wrong PINs, PIN change and export, holds no PIN, pepper, key, token, backup code or document number (a planted PIN makes it fail). Also `e2e/pin`, `e2e/payments-security`, `e2e/signup`. |
| TC-F08 | Backup restored, then a withdrawal replayed       | Human   | Needs a real backup and restore                                                                                                                                                                                                                                                    |
| TC-F09 | KYC expired or new restriction before commitment  | Pass    | `e2e/payments-security` "a restricted payer account is refused at authorization"; preconditions are checked again at authorization                                                                                                                                                 |
| TC-F10 | Urgent revocation of a partner key                | N/A yet | No partner key exists; the simulated keys are refused in production                                                                                                                                                                                                                |

## G — Service quality and data

| ID     | Scenario                                      | Status  | Evidence or gap                                                                                                                                                                                                                                                                                                                                                  |
| ------ | --------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TC-G01 | Reference load and peak                       | Human   | Needs a load test on the target hosting                                                                                                                                                                                                                                                                                                                          |
| TC-G02 | Component loss and restore                    | Human   | Needs the target hosting                                                                                                                                                                                                                                                                                                                                         |
| TC-G03 | Screen reader, large text, French and English | Partial | French and English everywhere, with a key parity test in each app. Missing: a human test with a screen reader and large text.                                                                                                                                                                                                                                    |
| TC-G04 | Modest phone and intermittent network         | Partial | No duplicate after a network loss (TC-C08 tests). Missing: a human test on a modest phone.                                                                                                                                                                                                                                                                       |
| TC-G05 | Closure and data-rights request               | Partial | `e2e/closure` (refused with money or a wrong PIN; frozen wallet from the request; support closes, nothing deleted, number kept, no sign-in; refusal; database guards; money arriving at the same moment; export, rectification answered, cap of 3), `apps/customer-mobile` privacy test. Missing: the deletion schedule waits for the retention matrix (DEC-17). |
| TC-G06 | ASVS/MASVS review and penetration test        | Human   | Self-review done (`docs/security-review.md`); the independent review and the penetration test are still to do                                                                                                                                                                                                                                                    |

## Requirements trace (REQ-01 to REQ-12)

| Requirement                    | Scenarios               | State                                        |
| ------------------------------ | ----------------------- | -------------------------------------------- |
| REQ-01 General payments        | D01–D05                 | D05 waits for a hotel connector              |
| REQ-02 Interfaces and rights   | A03, D11, F06           | Pass                                         |
| REQ-03 Account number          | A02                     | Pass; bank routing waits for a real bank     |
| REQ-04, REQ-05 PIN             | A04–A07, D07, D08       | Pass                                         |
| REQ-06 No SMS                  | A01, A08, A09           | Pass                                         |
| REQ-07 Unusual risk            | F01–F05                 | F03 false positives to measure               |
| REQ-08 Agents                  | C01–C10                 | Pass; the physical pilot remains             |
| REQ-09 Taxes                   | E01–E10                 | E01 and E07 partial, E04 waits for a partner |
| REQ-10 Salary and relatives    | B01, D06, D07, D11, D12 | Pass                                         |
| REQ-11 Tontines                | D09, D10                | Pass                                         |
| REQ-12 Simplicity and security | A–G                     | G group mostly human or not built            |

## Gaps that code can close next

1. TC-G05: the deletion schedule (needs the legal retention matrix, DEC-17).
2. TC-E07: tax period declaration linked to its remittance proof (needs the tax decisions, DEC-09).
3. TC-E01: an exemption rule (needs the tax decisions, DEC-09).

Everything else left needs people or real partners: B06, F03 (false positives on real traffic),
G03 and G04 (human tests), and the Human and N/A rows above.
