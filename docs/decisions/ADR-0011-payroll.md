# ADR-0011 — Employer funding and payroll

- Status: accepted (Phase 7 plan approved by Marc, 2026-11-29: decisions 1 to 5)
- Spec: ch. 4 (payroll preparer and approver), 8 ("Salaires et versements professionnels",
  "Autorisation des lots", "Données métier des salaires"), 13, 17 (PayrollBatch, PayrollItem), 18
  (`POST /payroll-batches`, `/validate`, `/approve`, `GET /payroll-batches/{id}/items`), 25 (TC-D06,
  D07, D11, D12), 27 (DEC-03)
- Scope: Phase 7 part 1 of 4 (API). The portal screens and the salary in the customer history come
  in part 2; tontines in parts 3 and 4.

## Decisions

1. **Funding is a SIMULATED bank transfer (decision 3).** The owner announces a transfer
   (`POST /organizations/{id}/funding-requests`) and receives an `FD-` reference. That credits
   nothing: spec ch. 8 separates "announced" from "available". The simulated bank's signed notice
   (`POST /simulated-bank/settlements`, the same HMAC channel as agent liquidity, ADR-0008) quoting
   that reference with the exact amount and currency credits the organization's account once
   (protected bank asset debited, organization credited). Every notice is kept; a different amount
   or a second notice is `MISMATCH` and credits nothing; a resent notice is answered as before.
2. **Two payroll roles (decision 2).** `PAYROLL_PREPARER` uploads and corrects files;
   `PAYROLL_APPROVER` approves and pays. Both see the organization's profile (new permission
   `org.profile`) and its payroll only: never sales, customers who paid, members or the balance.
   Managers and cashiers never see a salary (TC-D11: 403; people outside the organization get
   404). The owner may prepare or approve, never both on one version. Only an owner grants payroll
   roles.
3. **One file = one version; approval freezes it (TC-D07).** `POST /payroll-batches` creates the
   batch (employer, period `YYYY-MM`, the organization's account and currency).
   `POST /payroll-batches/{id}/versions` takes the file as `text/csv` (at most 1 MB and 500 lines,
   placeholders) and supersedes the live version, its approval included. A malformed file is
   refused whole with each line's errors. The database allows one live version per batch, never
   changes what was uploaded, and refuses any re-check or change of a line once its version is
   approved.
4. **The check (`/validate`) shows every error before anything is paid (spec ch. 8).** Duplicate
   reference, unknown account, account of an organization, inactive account, currency, reference
   already paid for this employer and period, missing fee or tax rules. A line identical to a paid
   one (same reference, account and net) is `SKIPPED`, so re-uploading a partly paid file pays only
   the rest (TC-D06); the same reference with another account or amount is an error, and a
   regularization uses its own reference and a reason (optional `motif` column). Each line is
   priced, and the version gets a content hash over every line, its payee, price and status.
   `funds_sufficient` says whether the account covers what remains to pay; it does not block.
5. **The approver approves the hash they saw.** `/approve` takes the version number and the
   content hash; another version or another hash is `QUOTE_CHANGED`. The preparer of the version
   never approves it (`SECOND_APPROVER_REQUIRED`, and a database CHECK). An approved version stays
   payable 30 days (placeholder), then a new version is needed.
6. **Each line is a payment order of its own, with a PIN (decision 1, DEC-03 default).** The payer
   (owner or approver, never the preparer, also refused by the database) gives their PIN for one
   line (`POST /payroll-items/{id}/pin-verifications`), then signs with the portal's passkey a
   challenge bound to the line's hash (the quote hash of the line, including the version's content
   hash and validity) (`/authorizations`). The PIN is never kept; the portal asks for it for every
   line. A single signature for a whole batch waits for DEC-03.
7. **Posting (decision 4, TC-D12).** In one transaction, under a shared lock on the version (a new
   upload waits) and a lock on the line: rights, version state and validity, line state, line hash,
   rules unchanged, accounts. The employer is debited net + fee + tax; the employee receives the
   exact net, nothing withheld or inferred; the fee (`FEE_REVENUE:PAYROLL`) and the tax lines stay
   separate. The employee receives without a PIN and is notified through the outbox
   (`payroll.received`, ids only). Fees and taxes are FICTIONAL: 100 XAF per line and 10 % of the
   fee, paid by the employer.
8. **Paid at most once (TC-D06).** A unique index on (employer, period, reference) where the line
   is `PAID` refuses a second payment whatever the version, the request or the race; two payments
   of one line give one 201 and one 409 `ALREADY_PAID`. Not enough money refuses the attempt
   (`INSUFFICIENT_FUNDS`) and leaves the line to pay; an employee account that closed after
   approval refuses the line (`FAILED`, `BENEFICIARY_UNAVAILABLE`), never pays another account.
9. **Minimal data (decision 5).** The file holds the period (batch), the line reference, the
   AURELIUS number, the net and the currency, plus an optional regularization reason. The holder's
   short name is shown for control. No gross, deductions or tax computation. The file itself is not
   kept, only its SHA-256.
10. **Export.** `GET /payroll-batches/{id}/export` returns the lines and results as CSV; every cell
    is quoted and a cell starting with `=`, `+`, `-`, `@`, tab or carriage return is prefixed with
    a single quote. `GET /payroll-template` returns the documented header.

## Consequences

- The customer history shows the salary in part 2 (from `payroll_items` with status `PAID`).
- Error codes are those of spec ch. 18; reasons are in `details` (`SECOND_APPROVER_REQUIRED`,
  `ALREADY_PAID`, `file_error`, per-line `errors`).
- Migration `0010_payroll.sql`; new SQL error class `AP015` for the payroll and funding guards.
