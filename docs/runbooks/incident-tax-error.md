# Incident — tax error (spec ch. 13, 23)

A tax was computed with a wrong rate, base, exemption or effective date, or a tax rule applied to
the wrong operations. The tax rules themselves are still placeholders (DEC-09 open); this
procedure is for real rules once they are decided.

## Detection

- Finance or compliance compares collected taxes with the expected amounts per rule version.
- A customer, merchant or the tax authority reports a wrong amount on a receipt.
- A quote fails with a missing tax configuration: this is not an error to fix by hand, the rule
  must be added (missing config is an error, never zero).

## Owner

Compliance (owner of tax rules), with finance for the amounts.

## Immediate protection

1. Stop the bad version: end it and add the corrected version through a `TAX_RULE_CHANGE`
   request (initiated by finance, approved by compliance). Quotes made after that use the new
   version; quotes already accepted keep theirs (they are bound to the authorization).
2. If the error is large or its scope unknown, stop new debits on the circuits that use the rule
   ([emergency stop](emergency-stop.md)) until the corrected version is approved.

## Evidence

The rule versions and their approval requests, the quotes and orders priced with the bad version
(each order keeps its quote version), and the tax amounts in the ledger.

## Communication

Compliance decides the message to customers and merchants, and to the tax authority. Regulatory
notifications are assessed by the authorised persons; the code sets no deadline.

## Recovery

Each correction is a new ledger transaction linked to the original (two-person `ADJUSTMENT`), from
the tax liability account to the customer or the reverse, as compliance decides. No journal entry
is edited or deleted. Receipts show the correction.

## Final verification

- No new quote uses the bad version.
- The sum of corrections equals the computed error per currency; the ledger check passes.
- Tax declarations for the period are redone if needed.
- Post-incident review: how the bad rule passed review, corrective actions, verification.
