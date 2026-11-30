# ADR-0016 — Account closure and data rights

- Status: accepted (plan approved by Marc, 2026-11-30)
- Spec: ch. 5 (account statuses "Fermeture demandée" and "Fermé"), ch. 21 (personal data, retention
  and closure), ch. 25 (TC-G05)
- Scope: closes the acceptance gap TC-G05. Builds on ADR-0002 (accounts), ADR-0014 (queues).

## Decisions

1. **Closure is asked by the holder, for a personal account only.** `POST
/v1/accounts/{id}/closure` needs the PIN (counted like any attempt) and a passkey login in the
   last 5 minutes. The account must be `ACTIVE`, empty (posted 0 and held 0), with no tontine still
   running and no open dispute. Otherwise 409 `CONFLICT` with `details.blockers`
   (`BALANCE_NOT_ZERO`, `OPERATIONS_PENDING`, `GROUP_MEMBERSHIP`, `DISPUTE_OPEN`,
   `ACCOUNT_NOT_ACTIVE`). The customer empties the account first: at the simulation stage there is
   no real bank account to send a balance back to (plan approved by Marc).
2. **From the request on, the wallet is frozen in the ledger.** The account goes to
   `CLOSURE_REQUESTED` and its ledger account to `FROZEN`, so every posting or hold on it is refused
   (`ACCOUNT_RESTRICTED`), in or out. A trigger checks, under the balance-row lock that every
   posting takes first, that the account is empty; money that arrives at the same moment refuses
   the request instead of being frozen in (`ACCOUNT_NOT_EMPTY`, AP018). The holder can withdraw
   the request (`POST …/closure/cancel`): the account and the wallet are `ACTIVE` again.
3. **Support decides, in a new `CLOSURE` queue.** `CLOSE` makes the account `CLOSED` and the
   wallet `CLOSED`; the database accepts `CLOSED` only with that decision recorded
   (`DECISION_REQUIRED`). `REJECT` makes the account active again (an investigation, for example).
   When no other account of the person remains open, closing revokes every passkey, session and
   unused backup code and marks the user `CLOSED`, so nobody can sign in. Nothing is deleted: the
   number stays in `account_numbers` (never reused), and the history, ledger lines and audit stay.
4. **Data rights.**
   - Access and portability are self-service: `GET /v1/privacy/export` (recent passkey check)
     returns the person's identity (document type and last 4 only), personal accounts and
     balances, the wallet's ledger lines, devices, their own security events, their requests and
     the retention matrix. Each export is audited and notified to the holder.
   - Rectification and erasure are requests (`POST /v1/privacy/requests`, reference `DR-…`, at
     most 3 open) answered by COMPLIANCE in a new `DATA_RIGHTS` queue. The decision note is the
     answer the customer reads. An erasure never removes what must be kept.
5. **Retention matrix: placeholder (DEC-17).** `services/api/src/privacy/privacy.policy.ts` and
   `docs/data-retention.md`. Only the 10 years for identification and traceability come from the
   spec (CEMAC regulation, article 50); every other family is `TO_DECIDE`. No automatic deletion
   runs until the matrix is approved.
6. **Notices.** A closure request, its withdrawal, the closure and a data export each queue a
   security notice for the holder (code only, as in 0015).
7. **Apps.** The customer app adds "Close my account" (blockers explained, PIN, pending state with
   withdrawal) and "My personal data" (download through the phone's share sheet, requests and
   answers). The operations portal shows the two new queues.

## Consequences

- TC-G05 is covered except the scheduled deletion, which waits for the retention matrix.
- Business accounts are closed with their organization, which is not built yet.
- A balance left by a customer who cannot empty their account (lost phone, deceased holder) needs
  a process with the partner bank (DEC-05) and the retention decisions (DEC-17).
