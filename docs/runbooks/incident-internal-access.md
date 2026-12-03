# Incident — undue internal access (spec ch. 16, 23)

A staff member looked at, exported or changed data outside their role or without a case; or a
staff account is suspected to be used by someone else.

## Detection

- The staff access log (`app.staff_access_log`, `GET /v1/ops/audit/access`) shows reads of
  customers without a case, searches in bulk, or exports outside working hours.
- A two-person request is initiated and approved in an unusual pattern (always the same pair,
  many in a row).
- A customer or a colleague reports it.

## Owner

The security lead with access admin. Compliance joins when personal data left the company.
The person under suspicion never takes part in the handling.

## Immediate protection

1. Access admin suspends the staff member with a `STAFF_SUSPEND` request. Once a second access
   admin approves it, the person's roles are revoked, their sessions end and their pending
   enrolment codes are cancelled, at once.
2. Pending two-person requests the person initiated or would approve are cancelled or left to
   others; the database already refuses that an initiator approves their own request.

## Evidence

Export the staff access log and audit events for the person and the window
(`GET /v1/ops/audit/access/export`, `GET /v1/ops/audit/events/export`). They are append-only;
nothing is edited. List the customers whose data was viewed.

## Communication

Management, HR, compliance. Customers whose data was exposed, with a message reviewed by
compliance. Regulatory notifications are assessed by the authorised persons under the applicable
obligations; this runbook sets no deadline.

## Recovery

Roles are given back (or not) through `ROLE_GRANT` requests after the decision. Any change the
person made with money effect (dispute credits, adjustments, fee or tax rule versions) is
reviewed; a correction is a new linked entry, never an edit.

## Final verification

- The suspended account cannot open a staff session.
- Every request and decision the person took in the window was reviewed by someone else.
- Post-incident review: cause (role too wide? missing alert?), corrective actions, verification.
