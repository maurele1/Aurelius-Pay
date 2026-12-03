# ADR-0025 — Business and security dashboard

- Status: accepted (plan approved by Marc, 2026-12-03, PR E of the gap list)
- Source: spec ch. 24 "Tableau de bord métier", "Tableau de bord financier et sécurité"; ch. 21;
  ADR-0017 (revenue view)

## Decisions

1. **Aggregates only.** `GET /v1/ops/dashboard?from&to` returns counts, rates (basis points) and
   durations for a period of business dates in Douala (1 to 366 days). No name, account number,
   identifier or amount of a person leaves the service. Agent points appear by their business name
   and city, for "claims per point". Each view is audited (`OPS_DASHBOARD_VIEWED`).
2. **Readers.** FINANCE, FRAUD, COMPLIANCE and AUDITOR. Support and access administrators do not
   need it.
3. **Money stays in the revenue view.** Volumes, gross and net revenue, agent commissions, losses
   and taxes are in `/v1/ops/finance/revenue` (ADR-0017): customer funds and taxes collected are
   never revenue. The dashboard links to it rather than repeating the figures.
4. **Definitions (spec ch. 24: accounts are not people, people are not active users).**
   - People signed up: users of kind PERSON created in the period. Accounts opened: personal
     payment accounts created in the period. Verified: personal accounts with KYC `VERIFIED`.
   - Active user: a person with at least one completed debit in the period (payment or cash
     withdrawal). Repeat: two or more. Retention: active in the previous period of the same
     length and active again in this one.
   - Merchants collecting: organizations with a completed merchant or bill payment received.
   - Payments, per type, for orders created in the period: completed, failed, abandoned (expired
     or cancelled before authorization), in progress. Success rate = completed / (completed +
     failed): an abandoned quote is not a failure. Execution time = authorization to completion,
     median and 95th percentile.
   - Agent network: active points, points that served, tills open now, deposits, withdrawals
     handed over or not served, service rate, median hand-over time.
   - Security: uncertain operations now by age (under 1 h, 1 to 24 h, over 24 h), open
     reconciliation gaps on time or overdue, risk decisions by outcome (denied = blocked
     attempts), reviews let through (possible false positives) or refused, PINs locked now,
     account recoveries, claims by category and by agent point, circuits stopped (ADR-0024).
5. **Not measured yet, said so.** The cash-reduction indicators need periods that are not decided
   (`cash_reduction: NOT_DEFINED`). Duplicate events absorbed are not counted: replays answered
   from the idempotency store leave no trace (`duplicates_absorbed: NOT_MEASURED`). Both are in
   the placeholders table until decided.

## Consequences

- Operations portal: "Dashboard" page with a period, linked from home for the four roles.
- Tests: `tests/e2e/src/dashboard.spec.ts` (own database, since counts are global),
  `apps/operations-web/src/test/dashboard.test.tsx`.
