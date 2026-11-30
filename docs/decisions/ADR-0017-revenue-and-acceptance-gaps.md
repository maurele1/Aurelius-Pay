# ADR-0017 — Revenue view and the last acceptance gaps code can close

- Status: accepted (plan approved by Marc, 2026-11-30)
- Spec: ch. 9 (bills), ch. 13 (fees and taxes), ch. 16 (logs), ch. 23 ("Tableau de bord
  financier"), ch. 25 (TC-A03, TC-D04, TC-E06, TC-E09, TC-F07)
- Scope: closes the gaps listed at the end of `docs/acceptance-checklist.md` that need no human and
  no real partner. Builds on ADR-0006 (invoices), ADR-0013 (organizations), ADR-0015 (finance).

## Decisions

1. **Revenue comes from the ledger only (TC-E09).** `GET /v1/ops/finance/revenue?from&to` (FINANCE
   and AUDITOR, every view audited as `OPS_REVENUE_VIEWED`) reads one period of business dates, 1
   to 366 real days, per currency:
   - gross revenue is the `FEE_REVENUE` family only, by source account;
   - agent commissions (`AGENT_COMMISSION_EXPENSE`) and losses (`LOSSES_AND_RETURNS`) are subtracted
     to give the net;
   - taxes collected and paid to the authority (`TAX_PAYABLE`) and the balances owed to customers,
     businesses, agents and groups at the end of the period are shown apart, never added;
   - volumes count completed operations by type (Douala dates), principal only, fees excluded;
   - partner and hosting costs are not in the ledger yet: the report says `NOT_TRACKED` instead of
     guessing. Outside production every fee is a placeholder, so the report carries `simulation`.
     The operations portal has a "Revenue" page in French and English.
2. **A refused look at another organization is a security event (TC-A03).** The caller still gets
   the same 404 as for something that does not exist. The server records `ORG_ACCESS_REFUSED` with
   the object and whether the organization exists, outside the caller's transaction so the refusal
   does not roll it back. Covers organizations, their locations, tills and cashier grants.
3. **A biller that never confirms opens a reconciliation item (TC-D04).** Migration 0017 adds the
   source `BILLER_WATCH` and the kind `BILLER_UNCONFIRMED`. The worker calls
   `app.open_unconfirmed_bill_items` every minute: each bill payment still `PENDING` after the
   deadline gets one item for FINANCE, with the amount, invoice reference and biller code. One item
   per payment, ever (a resolved item is not reopened). The payment is never replayed or marked
   failed. Only that function can open such an item; the application role cannot.
   **PLACEHOLDER:** the deadline is 24 hours and the item is due within 2 days
   (`services/workers/src/biller-confirmation.ts`); each biller contract (lot L06) sets the real one.
4. **The jurisdiction never comes from the network (TC-E06).** Already true by design; a test now
   sends a quote from a foreign address, with French headers, through a trusted proxy, and checks the
   same Cameroonian rule and taxes apply.
5. **Logs are scanned for secrets (TC-F07).** An end-to-end test captures the real API and worker
   output during sign-up, login, payments, wrong PINs, a PIN change and an export, and fails on any
   PIN, pepper, key, session token, backup code, document number, bearer header, JWT or PIN
   verifier.

## Consequences

- The acceptance checklist has no `Missing` row left. What remains needs real partners, people,
  or decisions: TC-B06 (reordered webhooks from a real bank), TC-E01 and TC-E07 (tax decisions,
  DEC-09), TC-F03 (false positives on real traffic), TC-G03 and TC-G04 (human tests), TC-G05
  deletion schedule (DEC-17), and the Human and N/A rows.
- Variable costs join the revenue view when partner invoices are posted to the ledger.
