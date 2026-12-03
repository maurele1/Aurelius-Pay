# Emergency stop per circuit (spec ch. 22, ADR-0024)

An emergency stop suspends the **new debits** of one circuit. Consultation, orders already
authorized and claims (disputes, support cases) go on. It is the first protection in several
incident procedures: a partner that does not answer, a leaked key, many suspicious debits, a tax
error, a bank gap, a restored database.

## Circuits

| Circuit              | What a stop refuses                                                     |
| -------------------- | ----------------------------------------------------------------------- |
| `INTERNAL_TRANSFER`  | New quotes, and the authorization of orders quoted before the stop      |
| `MERCHANT_PAYMENT`   | Same, for payments to merchants (QR, links, invoices)                   |
| `BILL_PAYMENT`       | Same, for bills                                                         |
| `GROUP_CONTRIBUTION` | Same, for tontine contributions                                         |
| `REFUND`             | New refund quotes, and the approval of refunds prepared before the stop |
| `CASH_DEPOSIT`       | New deposit quotes and deposits at agents                               |
| `CASH_WITHDRAWAL`    | New withdrawal quotes and the customer's authorization of a withdrawal  |
| `PAYROLL`            | The payment of each salary (a batch already paid stays paid)            |

What was authorized before the stop goes to its end: an order in review, a withdrawal whose funds
are reserved, a delivery in progress. Nothing is reversed by a stop.

## Who

- **Stop:** one person with the FRAUD or FINANCE role, in the operations portal
  (Emergency stops → reason → Stop this circuit), after a fresh passkey check. It takes effect at
  once: the database itself refuses the new debits (error `PERMISSION_DENIED`, reason
  `CIRCUIT_STOPPED`, with the circuit), whatever the application does.
- **Reopen:** two people. FINANCE prepares a "Circuit reopening" request with the reason; another
  person with the FRAUD role approves it in "Two-person requests". The initiator never approves.
  The database refuses a reopening that no approved request explains.

## Steps

1. Stop the circuit with a reason that names the incident (for example "Partner X does not answer,
   incident 2026-12-03"). The reason is kept in the history and in the audit trail.
2. Tell support: the apps show "This service is paused for now" on a refused debit. Support can see
   the state of every circuit in the portal.
3. Follow the incident's own procedure (see [README](README.md)).
4. When the cause is fixed and verified, FINANCE requests the reopening; FRAUD checks the reason
   and approves. Watch the first debits after reopening.

## Verification

- Every stop has a reopening, or an owner who keeps it stopped on purpose.
- The history of each circuit (portal, "History") matches the incident timeline.
- Post-incident review: was the stop fast enough, and was the right circuit stopped.
