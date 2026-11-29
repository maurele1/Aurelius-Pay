# ADR-0009 — Cash withdrawals, uncertain delivery and disputes

- Status: accepted (Phase 6 plan approved by Marc, 2026-11-29: decisions 3, 5, 6 and 7)
- Spec: ch. 11 ("Retrait d'espèces", "Coupure pendant un retrait"), 15 (example C), 16, 17
  (CashOperation, Dispute), 18 (`POST /cash-withdrawal-quotes`, `/cash-operations/{id}/accept`,
  `/delivery-start`, `/delivery-confirm`, `/disputes`; `AGENT_UNAVAILABLE`,
  `CASH_DELIVERY_UNCERTAIN`), 23, 25 (TC-C02, C03, C04, C05, C09, F05)
- Scope: Phase 6 part 2 of 3. The agent app and the customer's withdrawal screen come in part 3;
  the resolution of cases by operations comes with Phase 8.

## Decisions

1. **The customer starts a withdrawal, never the agent (TC-C09).** In the customer app: a quote
   for one agent point (`POST /cash-withdrawal-quotes`), the customer's own PIN, then the passkey
   of the customer app (`POST /cash-operations`, kind `WITHDRAWAL`). The agent app can neither
   quote nor confirm a withdrawal (403); an account number or a printed QR identifies an account,
   it never authorizes a debit. The PIN is never given to the agent.
2. **Reserved, then debited after the delivery.** Confirming reserves the total (cash, fee and
   taxes) with a ledger hold without deadline, after the same risk policy and account limits as
   payments, in one transaction (no check-then-debit: two withdrawals of 8 000 on 10 000 never
   both reserve). A risk REVIEW refuses a withdrawal (it cannot wait at the counter).
3. **The withdrawal code (decision 5).** 8 crypto-random digits, shown once to the customer with a
   QR payload `aurelius-wd:v1:<operation>:<code>`. Only `sha256(operation | code)` is stored, so
   the same digits never open another withdrawal and an idempotent replay cannot show the code
   again (the customer cancels and starts again). Valid 10 minutes before acceptance, 5 attempts per
   withdrawal (the fifth cancels it and releases the funds), 20 wrong codes per operator and hour
   (placeholders).
4. **Acceptance at the operator's own open till of that point (TC-C03).** Another point or another
   agent sees 404. The till must hold the cash (opening count, plus deposits, less withdrawals
   whose delivery started, less withdrawals already accepted); otherwise nothing is engaged:
   `AGENT_UNAVAILABLE`, `details.reason = AGENT_CASH`, and the customer cancels and goes to another
   point (TC-C02). A point without an open till refuses the quote (`NO_OPEN_TILL`). The agent
   limits (per operation, point and day, till, operator and day) count deposits and withdrawals
   together.
5. **States (spec ch. 11).** CREATED → AUTHORIZED → FUNDS_RESERVED (one transaction, three events)
   → ACCEPTED → DELIVERY_IN_PROGRESS → DELIVERY_DECLARED → COMPLETED. Before acceptance, expiry
   (the worker, or the API before reading) or cancellation releases the reservation; the customer
   may also cancel an accepted withdrawal, since nothing is handed over before `delivery-start`.
   The database (trigger) allows only these transitions, keeps the quote, code and hold of an
   operation unchanged, never rewrites a time already recorded, and refuses EXPIRED or CANCELLED
   once the delivery started. Every step is kept in `cash_operation_events`.
6. **One debit, after the declaration (example C, TC-C04 financial).** `delivery-confirm` first
   records DELIVERY_DECLARED, then captures the hold: the customer is debited by the total, the
   agent float credited by the cash handed over, the fee and taxes on their own lines, the
   commission (FICTIONAL 0.5 %, cap 2 500, decision 3) on its own transaction. A resent
   confirmation replays the completed operation: the capture is by reference and the hold can be
   captured once, so the float is never credited twice.
7. **Uncertain delivery (TC-C04, `CASH_DELIVERY_UNCERTAIN`).** A started delivery never expires and
   is never refunded by itself; it is never redone either (one operation per quote). The operator
   reports a doubt (`CASH_DELIVERY_UNCERTAIN` case), the customer reports cash not received, or the
   worker flags a delivery left in progress for 30 minutes (placeholder): the operation becomes
   DISPUTED, a case is opened, and the funds stay reserved until operations decide (Phase 8).
   Cancelling, starting again or confirming it answers 409 `CASH_DELIVERY_UNCERTAIN` with the case
   reference. A till keeps open while a withdrawal on it is accepted or being handed over.
8. **Disputes (spec ch. 23, TC-C05).** Categories for now: DEPOSIT_NOT_CREDITED (the point, the
   time and the amount, and the references available, with or without an operation),
   CASH_NOT_RECEIVED, INCORRECT_AMOUNT and CASH_DELIVERY_UNCERTAIN. A case belongs to the customer
   concerned and is assigned to operations; the agent concerned never reads a customer's case (an
   operator reads only the cases it reported). One open case per operation. Cases are never
   rewritten (only their status will change, Phase 8); evidence (notes and references) is
   append-only. No delay or refund is promised: `automatic_refund` is always false.

## Consequences

- No new error code: the reasons go in `details` (`AGENT_CASH`, `NO_OPEN_TILL`,
  `WITHDRAWAL_CODE_INVALID`, `WITHDRAWAL_IN_PROGRESS`…).
- Limits of the customer's account are consumed when the funds are reserved and not given back if
  the withdrawal expires or is cancelled (conservative; to revisit with DEC-07).
- The velocity signals of the risk policy count payments only; withdrawals will join them with the
  supervision work of Phase 8 (spec ch. 11 "Liquidité et supervision").
- The fee, tax, commission, code length and durations are placeholders, listed in
  [README.md](README.md).
