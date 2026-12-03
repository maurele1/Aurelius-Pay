# Incident — bank discrepancy (spec ch. 15, 23)

The money held at the partner bank (safeguarding account, agent liquidity, settlements) does not
match what the ledger says. Today the bank is simulated (lot L06, DEC-05 open): this procedure is
written for the real partner and rehearsed on the simulation.

## Detection

- The daily ledger check fails or opens reconciliation items (`DAILY_CHECK`, kinds
  `TRIAL_BALANCE`, `PROJECTION_MISMATCH`, `HOLD_MISMATCH`, `UNBALANCED_TRANSACTION`,
  `NEGATIVE_BALANCE`); see `GET /v1/ops/ledger-checks`.
- Finance compares the bank statement with the ledger and opens a `SETTLEMENT_MISMATCH` item
  (`POST /v1/ops/reconciliation-items`).
- A settlement notice arrives that matches no liquidity request, or a signature is refused.

## Owner

Finance. The security lead joins when the cause could be fraud or a leaked key.

## Immediate protection

1. Do not adjust anything to "make it match". Every discrepancy stays an open reconciliation item
   with an owner and a due date until it is explained (spec ch. 15).
2. If the gap grows or its cause is unknown, stop the circuits whose money depends on the bank:
   `CASH_DEPOSIT`, `CASH_WITHDRAWAL` and `PAYROLL` ([emergency stop](emergency-stop.md)).
   Consultation and orders already engaged continue. Agent liquidity and payroll funding are
   credited only on a verified settlement notice: confirm none while the gap is unexplained.
3. Freeze nothing by hand in the database. Customer balances are never edited.

## Evidence

Bank statement lines, settlement notices with their signatures, liquidity requests, the ledger
transactions of the accounts concerned, the reconciliation items and their notes.

## Communication

Finance management, the partner bank, and the auditors. Regulatory notifications are assessed by
the authorised persons under the applicable obligations; no deadline is set in code.

## Recovery

- Explained timing differences: close the item with a `RECONCILIATION_CLOSE` request (two people).
- A real error on our side: an `ADJUSTMENT` request (two people) posts a new linked ledger
  transaction from the right account. Nothing is edited or deleted.
- An error at the bank: the bank corrects it; the item stays open until the statement shows it.

## Final verification

- All items of the incident are `RESOLVED` with a request id.
- The next daily ledger check passes, and the bank statement and the ledger agree.
- Circuits stopped in step 2 are reopened only after this check (two people).
- Post-incident review: cause, corrective actions, verification.
