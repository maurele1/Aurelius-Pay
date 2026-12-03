# ADR-0022 — Disputes about payments and compromised accounts

- Status: accepted (plan approved by Marc, 2026-12-03, PR C of the gap list)
- Source: spec ch. 16, 17 (Dispute), 18 (errors), 23 "Typologie de litiges"; ADR-0009, ADR-0014

## Decisions

1. **Categories.** Besides the 4 cash categories (ADR-0009): `DUPLICATE_PAYMENT`,
   `WRONG_BENEFICIARY`, `BILL_NOT_RECONCILED`, `UNEXPECTED_FEES`, `SERVICE_NOT_PROVIDED`,
   `ACCOUNT_COMPROMISED`, `RECOVERY_CONTESTED`. Card contestation is not a category: there is no
   payment card product. `GET /v1/disputes/categories` gives, for each, the subject, the evidence
   asked, the advisory team, the possible resolutions and the protective measures
   (`disputes.policy.ts`).
2. **A payment case names one order of the customer.** `app.disputes.payment_order_id`. The
   database checks that the order was paid by the customer from their own (personal) account, that
   it is `COMPLETED`, and that its type fits (`BILL_PAYMENT` for a bill not reconciled, merchant or
   bill payment for a service not provided, fees or taxes above zero for unexpected fees). Another
   person's order answers 404 in the API. One open case per order.
3. **The amount in dispute comes from the order.** The insert trigger sets the currency, the amount
   and the time from the order, whatever the body says: the whole debit, or only the fees and taxes
   for `UNEXPECTED_FEES`. The existing credit flow applies unchanged: support takes the case, a
   credit is a two-person `DISPUTE_CREDIT` request approved by finance, posted from Losses and
   returns, capped by the database at the amount in dispute. A case with no amount is never
   credited (the guard now refuses a missing cap instead of comparing with NULL).
4. **No automatic refund.** Nothing is refunded when a case opens, for any category. A merchant
   may still refund through the refund flow (ADR-0007); support decides otherwise.
5. **Account compromised.** Opening the case (with or without an order) puts the person's own
   `ACTIVE` accounts in `RESTRICTED` and ends every other session of the person, in the same
   transaction, with a status-history reason `ACCOUNT_COMPROMISED DS-…`. A restricted account sends
   nothing (every debit path checks `ACTIVE`, and authorization re-checks it), but the person still
   reads balances and history. One open compromised case per person.
6. **Only support lifts it.** A new one-person decision `LIFT_RESTRICTION` on the dispute (role
   SUPPORT, never on one's own account). A trigger on `app.payment_accounts` refuses
   `RESTRICTED → ACTIVE` for the application role unless a `LIFT_RESTRICTION` review on a
   compromised case of that person is written in the same transaction. The schema owner (incident
   steps, migrations) is not concerned. A compromised case cannot be closed, rejected or credited
   while the restriction it set is still on (`409 RESTRICTION_ACTIVE`), so no account stays
   restricted with nobody in charge.
7. **Response times.** Not decided (DEC-17 "Conservation et réclamations": response times,
   recourse). The catalogue reports `response_time.status = NOT_CONFIGURED`; nothing is invented.

## Consequences

- Customer app: "Report a problem" on a final receipt, and "My account is used by someone else"
  in the account screen. Operations portal: the new categories, the payment in dispute and the
  "Lift the account restriction" action, in French and English.
- Tests: `tests/e2e/src/payment-disputes.spec.ts` (amount from the order, ownership, one case per
  order, types, credit cap at fees and taxes with two people, immutability, restriction, other
  sessions ended, database refusal of a lift without decision, lift then close).
