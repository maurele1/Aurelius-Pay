# ADR-0024 — Emergency stop per circuit

- Status: accepted (plan approved by Marc, 2026-12-03, PR D of the gap list)
- Source: spec ch. 22 "Déploiement" and "Sauvegardes et reprise", ch. 4 (two-person rule), ch. 23

## Decisions

1. **Eight circuits.** `app.circuits` holds one row per circuit of new debits:
   `INTERNAL_TRANSFER`, `MERCHANT_PAYMENT`, `BILL_PAYMENT`, `GROUP_CONTRIBUTION` (the operation
   types of payment orders), `REFUND`, `CASH_DEPOSIT`, `CASH_WITHDRAWAL`, `PAYROLL`. A stop is
   global for the circuit; per-country, per-partner or per-pilot stops wait until those exist.
2. **What a stop refuses.** The database refuses the start of a new debit on a stopped circuit,
   with SQLSTATE `AP021` (`CIRCUIT_STOPPED: <circuit>`): new payment, refund, deposit and
   withdrawal quotes; the authorization of a payment order still awaiting it; the approval of a
   refund still awaiting it; a new cash operation; the payment of a salary. The API answers
   `PERMISSION_DENIED` with `details.reason = CIRCUIT_STOPPED` and the circuit (no new error code
   outside spec ch. 18, same as `FEATURE_DISABLED`).
3. **What goes on.** Consultation, orders already authorized (review, processing, reserved
   withdrawals, deliveries), claims (disputes and support cases) and every credit that settles an
   engaged operation. A stop never reverses anything.
4. **No race with a stop.** The check reads the circuit's row with a share lock: a stop waits for
   the debits that are starting, and every debit that starts after it sees it.
5. **One person stops, two reopen.** FRAUD or FINANCE stops at once, with a reason and a fresh
   passkey check (`POST /v1/ops/circuits/{circuit}/stop`). Reopening is a two-person request
   `CIRCUIT_REOPEN`: FINANCE prepares it, FRAUD approves it, never the initiator. The database
   refuses a reopening that no approved request about that circuit, made after the stop, explains.
   One pending reopening per circuit.
6. **History.** Every stop and reopening is written by the database in the append-only
   `app.circuit_events`, and in the audit trail. Every active staff member sees the circuits'
   state and history, so that support can explain a refusal.
7. **Confirmed.** Who stops and who reopens was confirmed by Marc on 2026-12-03: stopping must be
   fast, so one person suffices; reopening is riskier, so it takes two.

## Consequences

- Operations portal: "Emergency stops" page (state, stop with a reason, request a reopening,
  history); reopening requests appear in "Two-person requests".
- Apps: a refused debit shows "This service is paused for now" (customer, agent, business).
- Runbooks: [emergency-stop.md](../runbooks/emergency-stop.md); the incident procedures point to it.
- Tests: `tests/e2e/src/circuit-stops.spec.ts` (own database, since a stop is global),
  `apps/operations-web/src/test/circuits.test.tsx`.
