# Incident — a partner is unavailable (spec ch. 20, 23)

A bank, biller, hotel, notification provider, licence registry or tax authority does not answer,
answers late, or answers errors. Today every partner is simulated; this procedure is written for
the real ones and rehearsed on the simulations.

## Detection

- Outbox events for the connector pile up or retry (`app.outbox_events`, worker logs).
- Paid bills stay without biller confirmation: the worker opens a `BILLER_UNCONFIRMED`
  reconciliation item after the waiting time (TC-D04).
- Customers see `PROVIDER_PENDING` or `PROVIDER_UNKNOWN` on their orders.

## Owner

Operations on duty, with the partner manager. Finance joins when money is waiting.

## Immediate protection

1. Never repeat a payment to "push it through". An order in `PROVIDER_PENDING` or
   `PROVIDER_UNKNOWN` is looked up, not re-sent; the idempotency key protects the partner call.
2. When new orders would only add to the queue, stop new debits on that circuit ([emergency stop](emergency-stop.md)) and say so in the app. Consultation, orders already engaged and claims go on.
3. Keep the outbox: it delivers once the partner answers again. Do not purge events.

## Evidence

The connector's request and response log (masked), outbox events and their attempts, orders and
their status history, the partner's status page or ticket.

## Communication

Customers in the app (status of their order in plain words, no promise of an automatic refund).
Merchants and billers concerned. Regulatory notifications are assessed by the authorised persons;
no deadline is set here.

## Recovery

When the partner answers, the worker delivers the outbox and reads the confirmations. Orders
whose result stays unknown are reconciled one by one with the partner's records; a refund or a
credit follows the normal two-person flows.

## Final verification

- No outbox event of the connector is left pending without an owner.
- Every order of the window has a final status or an open reconciliation item.
- Stopped circuits are reopened (two people) and announced.
- Post-incident review: cause, corrective actions, verification.
