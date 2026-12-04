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
5. **Cash reduction, by calendar month** (confirmed by Marc, 2026-12-04). For each month the
   period touches, in XAF: entries are money coming from outside, counted once (completed cash
   deposits and settled employer bank fundings; an agent's float is not a second entry, and a
   transfer inside the system is a use, never a new entry). Against the money that entered, the
   dashboard compares customer cash withdrawals (count, people, rate) and personal electronic
   payments (count, rate). Rates only, no amounts; above 100 % the month spends money that entered
   earlier. Merchant withdrawals are `NOT_AVAILABLE`: no circuit lets a merchant take cash out yet.
   A first merchant payment is never read as lasting circulation (spec ch. 24).
6. **Duplicate requests absorbed** (confirmed by Marc, 2026-12-04). Each repeat of a financial
   request with the same Idempotency-Key that runs nothing is written in the append-only
   `app.idempotency_replays` (migration 0024) with the route, the outcome (`REPLAYED` with the
   stored response, or `IN_PROGRESS` refused while the first one still runs) and the time: never
   the person, the key or the body. The dashboard counts both for the period.

## Consequences

- Operations portal: "Dashboard" page with a period, linked from home for the four roles.
- Tests: `tests/e2e/src/dashboard.spec.ts` (own database, since counts are global),
  `apps/operations-web/src/test/dashboard.test.tsx`.
