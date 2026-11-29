# ADR-0014 — Operations work queues

- Status: accepted (Phase 8 decisions approved by Marc, 2026-11-29: decisions 3, 4 and 8; PR 18
  plan posted the same day)
- Spec: ch. 6 (recovery by identity review), 7 (risk review), 11 (agent disputes), 15 (ledger),
  16 (least privilege, two-person rule, logged access), 21 (data minimization), 23, 25
- Scope: Phase 8 part 2 of 3. Builds on ADR-0013 (staff, roles, two-person requests). The fee and
  tax editor, daily ledger check, reconciliation and audit viewer follow in part 3 (PR 19).

## Decisions

1. **Five queues, one role each to decide.** `RISK_REVIEW` (FRAUD), `RECOVERY` (SUPPORT prepares,
   COMPLIANCE approves), `KYC` and `KYB` (COMPLIANCE), `DISPUTE` (SUPPORT; a credit is approved by
   FINANCE). AUDITOR reads every queue and decides nothing. `GET /v1/ops/queues/{type}` lists
   what each case is about (amount, operation, category, reference), never who.
2. **Opening a case is logged with the case (decision 3).** `GET /v1/ops/cases/{type}/{id}` writes
   the staff access log (`CASE_REVIEW`, or `AUDIT` for an auditor) before it answers, and shows
   only that case's data: amounts and account numbers of a held payment; names, birth date,
   document type and the document's last 4 for an identity; the register data of a business; a
   dispute's facts, operation and evidence. Search (`GET /v1/ops/search`) takes a case reference
   (`DS-…`) or an account number, never a name, is audited (`OPS_SEARCH`) and answers like a queue.
3. **One-person decisions are rows in `app.ops_reviews`.** Each decision carries a required note,
   is written by the queue's role, never on the staff member's own customer account
   (`ROLE_REQUIRED`, `OWN_ACCOUNT` in the trigger) and cannot be changed or deleted. A case has at
   most one final decision (TAKE and NOTE excepted). The decision and its effect are one
   transaction; it needs a passkey check of the last 5 minutes.
4. **The database refuses every outcome without its decision (`APPROVAL_REQUIRED`).** A held order
   goes to AUTHORIZED only with a CAPTURE review and fails as RISK_REJECTED only with a RELEASE
   review; a recovery case is APPROVED only by an approved `RECOVERY_APPROVAL` request and REJECTED
   only by a REJECT review; `kyc_status` and `kyb_status` leave PENDING only with a review; a
   dispute is taken, rejected or closed only with its review and CREDITED only with an approved
   `DISPUTE_CREDIT` request.
5. **Capture pays with the money already held (risk review).** CAPTURE re-checks the payee,
   invoice and contribution, consumes the payer's limits at that moment and captures the hold
   (`ledger.captureHold`), never a second debit. If a limit or the payee now refuses, the hold is
   released and the order fails with that reason. RELEASE frees the hold. An undecided review
   still expires after 72 h (ADR-0004). Two analysts deciding at once: one wins, the other gets
   `CASE_DECIDED`.
6. **Recovery without a backup code (decision 4).** Creating a case without a code returns a
   one-time case secret (`aprcs_…`, only its hash is kept). SUPPORT checks the identity and
   prepares `RECOVERY_APPROVAL`; COMPLIANCE approves. The customer then collects the recovery token
   once with the case secret (`POST /v1/recovery-cases/{id}/token`); staff never see it. The
   customer-app screen for this comes later.
7. **Dispute credits (decision 4).** SUPPORT takes the dispute (it becomes UNDER_REVIEW and
   assigned), adds notes, then rejects it, closes it without credit, or prepares a
   `DISPUTE_CREDIT` of at most the disputed amount (else the agent operation's principal;
   `CREDIT_TOO_HIGH`). FINANCE approves; the credit is posted once
   (`dispute-credit:<id>`: DEBIT `LOSSES_AND_RETURNS`, CREDIT the customer's wallet). The database
   refuses a second approved credit and any change to the amount once requested.
8. **Simulated verifiers feed KYC and KYB (decision 8).** The simulated KYC and KYB connectors
   answer PENDING for a document or registration number ending in `REVIEW`, so the queues can be
   exercised; every case shows the SIMULATION flag. On COMPLIANCE approval a business is activated
   (its account opened) as the verifier would have done.
9. **Portal.** `apps/operations-web` shows the queues of the staff member's roles, the case, the
   decision buttons the API allows (`allowed_decisions`, `can_request`) and the search. Hiding a
   button is never the control: the API and the database refuse the rest.

## Consequences

- Every effect of a queue can be traced to a named decision or an approved request, and the
  database refuses a direct SQL attempt by the application role (tests in
  `tests/financial/src/queues.spec.ts`).
- Evidence on a dispute is still added by case id only; a richer evidence flow is a follow-up.
