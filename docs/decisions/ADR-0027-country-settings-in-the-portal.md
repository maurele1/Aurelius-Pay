# ADR-0027 — Countries, partner bank, domain and hosting from the operations portal

Status: accepted (approved by the owner on 2026-12-08). Cameroon is the only country at start.
Date: 2026-12-08

## Context

ADR-0026 made countries configuration, but adding one still needed a migration. The owner asked
(2026-12-08) to be able to choose another country and, for each country, record its partner bank,
domain and host from the administration portal, starting with Cameroon only. These are sensitive:
opening a country lets people open accounts there, so the two-person rule applies.

## Decision

1. `app.countries` gains `partner_bank` (a bank connector built in the code, `SIMULATED` today),
   `partner_bank_name`, `link_domain`, `hosting_provider` and `hosting_region` (migration 0026).
2. A new two-person request `COUNTRY_CHANGE` carries the whole row. **COMPLIANCE prepares,
   FINANCE approves**, never the same person (the existing SELF_APPROVAL trigger). One pending
   request per country.
3. The database enforces it, not only the API: for the application role, `trg_country_guard`
   accepts an INSERT or UPDATE only with a new `change_request_id` that points to an APPROVED
   `COUNTRY_CHANGE` whose payload equals the row exactly. A country is never deleted, and its code
   and currency never change (balances and limits are kept in that currency).
4. `app.country_events` keeps the history (ADDED, CHANGED, with the request), append-only.
5. Checks when preparing: the currency exists in the ledger, the time zone is known to
   PostgreSQL, the connector is one built in the code, and `SIMULATED` is refused in production for
   an open country.
6. Portal: page **Pays / Countries** (link in "Finance et audit" for COMPLIANCE, FINANCE and
   AUDITOR). Approval happens on the existing requests page. FR and EN.

## What the portal can and cannot change

| Setting                      | Effect                                                                                                                                                                  |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add a country, open/close it | Immediate: the country appears in `GET /v1/countries` and accounts can be opened there. It has no fee, tax or limit until those are decided (ADR-0026)                  |
| Time zone                    | Immediate for limit periods, agent days and tontine dates of that country                                                                                               |
| Partner bank                 | Picks one of the connectors built in the code. A real bank needs its connector first (DEC-05); the name is recorded                                                     |
| Link domain                  | Recorded. The mobile apps read their link domain at build time (`APP_LINK_DOMAIN`), so a new domain reaches them with a new build; passkey origins stay deploy settings |
| Hosting provider and region  | Recorded and displayed only. Moving hosting is a planned technical operation (DEC-16, `infrastructure/README.md`)                                                       |

## Deviations and limits

- The settings are recorded per country, but nothing yet routes money by `partner_bank`: there is
  only the simulated connector. Routing comes with the first real bank connector.
- Fees, taxes and limits of a new country stay a separate decision; the portal never invents them.
