# ADR-0015 — Fee and tax rules, daily ledger check, reconciliation and the audit trail

- Status: accepted (Phase 8 decisions approved by Marc, 2026-11-29: decisions 4, 6 and 7; PR 19
  plan posted the same day)
- Spec: ch. 13 (fees and taxes), 15 (ledger, reconciliation), 16 (two-person rule, logged
  access), 21 (audit), 25
- Scope: Phase 8 part 3 of 3. Builds on ADR-0003 (pricing rules), ADR-0013 (staff, two-person
  requests) and ADR-0014 (queues).

## Decisions

1. **A rule is never edited; a change is a new version from a future date.** FINANCE prepares a
   `FEE_RULE_CHANGE` or `TAX_RULE_CHANGE` request (`NEW_VERSION`, or `END` to set an end date). A
   fee change is approved by another FINANCE member, a tax change by COMPLIANCE; the initiator
   never approves. The effective date must be in the future when prepared and when approved
   (`EFFECTIVE_DATE_PASSED`); versions of one code never overlap (`RULE_OVERLAP`). Every version
   stays visible (`GET /v1/ops/pricing/rules`, state IN_EFFECT, PLANNED, ENDED or UNAPPROVED).
2. **The database refuses a rule without its approved request (`APPROVAL_REQUIRED`).** For the
   application role, a new `fee_rules`/`tax_rules` row must name an approved request of the right
   kind, carry exactly the approved values (each column is compared with the payload), and have
   `prepared_by`/`approved_by` equal to the request's initiator and decider. An end date must match
   an approved `END` request. Price columns stay immutable (ADR-0003).
3. **Placeholders.** Outside production every rule made from the portal is a placeholder, and
   placeholders stay refused in production (ADR-0003). The portal shows the SIMULATION flag.
4. **A daily ledger check at 00:30 Douala time; nothing fixed automatically (decision 6).** The
   worker runs `app.run_ledger_check(date, due)` once per business date (advisory lock, idempotent).
   It compares each wallet's projection and holds with the journal, and checks that every
   transaction balances, that no customer account is negative and that the trial balance is zero.
   Each finding opens a reconciliation item (`RC-…`) with an owner queue (FINANCE), a due date (2
   days) and a fingerprint, so a gap still open is not opened twice. A failed run writes an outbox
   event `ledger.check_failed`. Runs are append-only (`GET /v1/ops/ledger-checks`).
5. **Settlement gaps.** FINANCE reports a partner settlement that does not match the ledger
   (`POST /v1/ops/reconciliation-items`, recent passkey check); it opens the same kind of item.
6. **Gaps are resolved by an approved request (decisions 4 and 7).** FINANCE takes the item in the
   `RECONCILIATION` queue, then prepares an `ADJUSTMENT` (credit or debit of a customer wallet
   against `SUSPENSE:ADJUSTMENT` or `LOSSES_AND_RETURNS:ADJUSTMENT`) or a `RECONCILIATION_CLOSE`.
   Another FINANCE member approves; the adjustment is posted once (`adjustment:<request id>`) in the
   same transaction that resolves the item. A debit never makes a customer balance negative
   (`ADJUSTMENT_WOULD_OVERDRAW`, and the ledger's own guard). The ledger refuses any entry on
   these suspense or losses accounts whose reference is not an approved adjustment or dispute
   credit; an item is resolved only by its approved request and never deleted or rewritten.
7. **The audit trail, read only (decision 3).** AUDITOR reads the action log and the staff access
   log (`GET /v1/ops/audit/events`, `/access`), newest first, 100 per page, with filters (dates,
   action, actor, object, staff, customer, case type), and exports up to 10 000 rows as CSV (recent
   passkey check; cells a spreadsheet would run as a formula are escaped). Each view and each
   export is itself audited (`OPS_AUDIT_VIEWED`, `OPS_AUDIT_EXPORTED`) with the filters used.
8. **Portal.** `apps/operations-web` adds the fee and tax page (FINANCE prepares a version), the
   ledger checks page (with the settlement-gap form), the reconciliation queue and its resolution
   form, the new request kinds on the requests page, and the audit page (AUDITOR). Hiding a button
   is never the control.

## Consequences

- Prices, suspense and losses movements and reconciliation outcomes each trace to a named,
  approved request; a direct SQL attempt with the application role is refused (tests in
  `tests/financial/src/finance.spec.ts`), and two approvals at once move money once.
- Real partner statements are not imported yet: a settlement gap is reported by hand until a
  partner exists (DEC-02, DEC-03).
