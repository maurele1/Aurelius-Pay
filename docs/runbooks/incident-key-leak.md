# Incident — a key or secret has leaked (spec ch. 23)

Covers any server secret: `PIN_PEPPER`, `PAYMENT_LINK_KEY`, database credentials, a partner
signing key (today only the simulated bank's `SIMULATED_BANK_KEY`), a CI token or a cloud
credential. A leaked PIN or passkey of one customer is a compromised account, not this procedure.

## Detection

- The secret scan of the CI (`secrets` job, gitleaks) fails on a commit or pull request.
- A secret is seen in a log, a ticket, a chat, a screenshot or a public repository.
- A partner or a researcher reports it. Payment links verify but nobody issued them.

## Owner

The security lead on duty. Finance joins when the key protects money (payment links, bank
settlement notices). Access admin joins when the key gives access to staff tools.

## Immediate protection

1. Do not delete the commit or the message first: record where the secret appeared (evidence),
   then make it unreadable (revoke access to the repository, the channel or the file).
2. Revoke or rotate the secret in the secret manager, then redeploy every instance:
   - `PIN_PEPPER`: follow [pin-pepper-rotation.md](pin-pepper-rotation.md). The old pepper stays
     only as `PIN_PEPPER_PREVIOUS` for the rotation window; shorten that window to the minimum.
   - `PAYMENT_LINK_KEY`: replace it. Links signed with the old key stop verifying; merchants issue
     new links. No order or balance changes.
   - Database credentials: create a new role password, redeploy, then remove the old one.
   - Partner key: ask the partner to revoke it on their side too.
3. If the key could have signed money movements (settlement notices, payment links), stop the
   circuit concerned until step 2 is done (see the [emergency stop](emergency-stop.md) runbook, and the
   AP card flags in [ap-card-flags.md](ap-card-flags.md)).

## Evidence

Where and when the secret appeared, who could read it, the time of revocation, the audit events
and staff access log for the window (`GET /v1/ops/audit/events`, `GET /v1/ops/audit/access`),
and the orders created with the key during the window. Keep the evidence under the retention
policy; never paste the secret itself in the incident record.

## Communication

Internal: security lead, engineering, finance. Partners whose keys are involved. Customers only
when their data or money was exposed, with a message reviewed by compliance. Regulatory
notifications are assessed by the authorised persons under the applicable obligations; the
code and this runbook set no universal deadline.

## Recovery

New secret deployed everywhere, old secret revoked at the source, CI scan green on the cleaned
branch. Rewrite git history only with the repository owner's approval, and treat the secret as
leaked anyway.

## Final verification

- The old secret no longer works (try it in a non-production environment).
- The ledger check of the next business day passes (`GET /v1/ops/ledger-checks`).
- No order created with the old key during the window is left unexplained.
- Post-incident review: cause, corrective actions, and who verifies them by when.
