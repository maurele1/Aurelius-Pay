# ADR-0013 — Operations staff, access and the operations portal

- Status: accepted (Phase 8 plan approved by Marc, 2026-11-29: decisions 1 to 5)
- Spec: ch. 4 (internal roles: support, compliance, fraud, finance, audit, access administration),
  6, 16 (least privilege, two-person rule, separate sessions, logged access to customer data),
  17, 18, 21, 25
- Scope: Phase 8 part 1 of 3 (staff, access, OPERATIONS sessions, portal skeleton). The work
  queues come in part 2 (PR 18); the fee and tax editor, daily ledger check, reconciliation and
  audit viewer in part 3 (PR 19).

## Decisions

1. **Staff accounts are separate (decision 1).** `users.kind` is `PERSON` or `STAFF` and never
   changes. The database refuses a payment account, an organization membership, or any session
   other than `OPERATIONS` for a staff user, and an `OPERATIONS` session for anyone else
   (`STAFF_SEPARATION`). A staff member who is also a customer keeps two identities; their
   customer account may be named at enrollment, and every staff access to that account is refused
   (`OWN_ACCOUNT`).
2. **Roles.** `SUPPORT`, `COMPLIANCE`, `FRAUD`, `FINANCE`, `AUDITOR`, `ACCESS_ADMIN`. A staff
   member may hold several, except `AUDITOR`, which stands alone, and `ACCESS_ADMIN`, which never
   goes with `FINANCE` or `FRAUD` (`ROLE_CONFLICT`). An active role grant exists only through an
   approved request about that person; grants and revocations are never deleted.
3. **First administrators by command, then two people (decision 2).**
   `pnpm --filter @aurelius/api ops:bootstrap "A" "B"` runs as the schema owner, creates two
   `ACCESS_ADMIN` staff members and prints a one-time enrollment code for each. It refuses when an
   access administrator already exists or when `APP_ENV=production`. The application role cannot
   create a role grant without an approved request; only the schema owner can.
4. **Two-person requests (decision 4, for access).** `app.ops_requests` holds `STAFF_ENROLLMENT`,
   `ROLE_GRANT`, `ROLE_REVOKE` and `STAFF_SUSPEND`. An `ACCESS_ADMIN` prepares one with a reason;
   another `ACCESS_ADMIN`, never the initiator nor the person concerned (`SELF_APPROVAL`), decides.
   The database checks the same rules on a direct update (`SELF_APPROVAL`, `ROLE_REQUIRED`,
   `REQUEST_IMMUTABLE`). The effect is applied in the approval's transaction; decisions are
   serialized by a transaction advisory lock, so two approvals of one request have one effect and
   two concurrent removals of administrators never leave fewer than two (`LAST_ADMINS`). A request
   expires after 7 days. The other two-person kinds of decision 4 (fee and tax rules, adjustments,
   money-moving dispute decisions, recovery without a backup code, settlement mismatches) reuse
   this table in parts 2 and 3.
5. **Enrollment.** The enrollment request creates a `PENDING_PASSKEY` staff member. Approval
   grants the roles and returns a device-link code (audience `OPERATIONS`, valid 24 h) in that
   answer only. The staff member types it on the portal's `/enroll` page, which registers a
   passkey from the portal's origin and activates them. Rejection, cancellation or expiry
   suspends the pending member. A device link for `OPERATIONS` is created only from an approved
   request (or by the bootstrap command).
6. **OPERATIONS sessions (decision 5).** The WebAuthn origin decides the audience: a passkey from
   `WEBAUTHN_OPERATIONS_ORIGINS` (local default `http://localhost:3002`) opens an `OPERATIONS`
   session, a staff passkey from any other origin is refused, and a customer passkey never opens
   one. Passkey at each login; refresh token 15 minutes (the idle limit); no refresh 8 hours after
   the login; a passkey check in the last 5 minutes before preparing or deciding a request. A
   suspended staff member's sessions stop working at once. Operations routes accept only
   `OPERATIONS` sessions, and those sessions open no other route.
7. **Customer data only from a case (decision 3).** `StaffAccessService.open` is the only way to
   read customer data from operations code: it requires a case type, case id and purpose, refuses
   the staff member's own customer account, and writes an append-only row to
   `app.staff_access_log` (no update, no delete for the application role). Search by reference or
   account number only, never by name, comes with the queues in part 2.

## Consequences

- Migration `0012_operations.sql`; `sessions.audience` and `device_links.audience` gain
  `OPERATIONS`; `device_links` gains `created_by_request`.
- New API routes under `/v1/ops` (OpenAPI 0.14.0) and the app `apps/operations-web` (port 3002).
- Placeholders logged in `README.md`: 15 min idle, 8 h maximum, 24 h enrollment code, 7-day
  request, at least two access administrators, staff charter version `staff-charter-draft`.
