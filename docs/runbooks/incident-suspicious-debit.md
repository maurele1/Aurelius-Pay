# Incident — suspicious debit (spec ch. 16, 23)

A customer reports a debit they did not make, or the risk engine and the fraud team see debits
that look like account takeover, mule activity or abuse of a merchant or an agent.

## Detection

- The customer opens a case in the app (dispute, or "my account was compromised", which restricts debits at once).
- Risk decisions hold orders for review (`RISK_REVIEW` queue in the operations portal).
- Patterns in the audit events: new device then high-value debits, many failed PIN attempts,
  recovery followed by transfers.

## Owner

The fraud team. Support owns the contact with the customer; finance owns any credit.

## Immediate protection

1. Protect the customer first: revoke their other sessions and devices, and keep the account
   restricted for debits until the customer has recovered access (account recovery, new PIN).
   The restriction from the operations portal comes with the "account compromised" case; until
   then it is a recorded schema-owner step on `app.payment_accounts.status` (`RESTRICTED`).
2. Orders held in review: the fraud team captures or releases them (`CAPTURE` / `RELEASE`);
   releasing a hold returns the funds, capturing completes the order.
3. If many accounts are hit through one channel, stop that circuit's new debits ([emergency stop](emergency-stop.md)).
4. Never reverse a completed payment by editing the ledger. A refund comes from the payee
   (refund order) or, when it is owed by us, from a two-person `DISPUTE_CREDIT`.

## Evidence

The orders with their quotes, authorizations (device, passkey, PIN check time), risk decisions,
the account's sessions and devices, audit events, and the payee's account activity.

## Communication

The customer through their case, with the real follow-up and the recourse available (no promise
of an automatic refund). The payee's bank or partner when funds left the platform. Regulatory
notifications are assessed by the authorised persons; no deadline is set here.

## Recovery

The customer recovers access, sets a new PIN, and the restriction is lifted by support. Cases are
decided; credits are two-person requests capped at the amount in dispute.

## Final verification

- The customer's old sessions and devices are revoked; the new ones are theirs.
- Every case of the incident is decided; credits appear in the ledger as linked transactions.
- Payees confirmed as mules are restricted.
- Post-incident review: which risk rule missed it, what changes (human-validated, spec ch. 24).
