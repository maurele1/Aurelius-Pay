# ADR-0026 — Names, partners, hosting and countries are configuration

Status: accepted. Step 1 (names) and step 2 (countries, approved by the owner on 2026-12-08) are built.
Date: 2026-12-08

## Context

On 2026-12-08 the owner recorded three provisional decisions, all subject to legal confirmation:
DEC-05 (a partnership with a COBAC-licensed bank, candidates Afriland First Bank, Ecobank
Cameroun, UBA Cameroun), DEC-01 (brand AURELIUS PAY, domains `aureliuspay.cm` and
`aureliuspay.com`, OAPI trademark search) and DEC-16 (pilot on a major cloud close to Cameroon,
e.g. AWS `af-south-1`). His condition: the app must be able to work in any country, and he must
be able to change these names later without rewriting the app.

## Audit (2026-12-08)

| Item                                                                         | Before this change                                                                                                | After step 1                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Partner bank                                                                 | Not named anywhere. Only a SIMULATED bank behind its own connector (`simulated-bank.ts`), refused in production   | Unchanged. A real bank will be a new connector; nothing in the ledger or business modules names a bank                                                                                                                                              |
| Domains                                                                      | Already configuration: `APP_LINK_DOMAIN` (apps), `WEBAUTHN_RP_ID` and `WEBAUTHN_*_ORIGINS` (API)                  | Unchanged                                                                                                                                                                                                                                           |
| Hosting provider and region                                                  | Not in code. The API and workers read only URLs and secrets from the environment                                  | Rule written in `infrastructure/README.md`: future infrastructure-as-code takes the region as a variable                                                                                                                                            |
| Brand name                                                                   | Written in ~80 translations, app names, portal titles, the passkey prompt and the bank transfer beneficiary label | One setting per deployable: `BRAND_NAME` (API), `EXPO_PUBLIC_BRAND_NAME` (mobile apps), `NEXT_PUBLIC_BRAND_NAME` (portals, `BRAND_NAME` build arg of `web.Dockerfile`). Translations use `{{brand}}`; a test fails if a translation writes the name |
| Store identifiers                                                            | `pay.aurelius.customer` / `.agent` written in `app.config.ts`                                                     | `APP_ID` build setting, same defaults. It cannot change after the first store release                                                                                                                                                               |
| QR and link scheme `aurelius:pay`, `aurelius:meet`, Expo `scheme` and `slug` | Written in code                                                                                                   | Kept on purpose: technical identifiers never shown to people. Changing them would break QR codes already printed; a rename would accept the old and the new scheme side by side                                                                     |
| Account number                                                               | `AP` + country + 14 digits + 2 check digits; the country is a parameter                                           | Unchanged (DEC-04 approved)                                                                                                                                                                                                                         |
| Data model                                                                   | `country` columns accept any ISO code; currencies are rows of `ledger.currencies`; limits are keyed by currency   | Unchanged                                                                                                                                                                                                                                           |

## Step 2: countries, currencies and time zones (approved by the owner on 2026-12-08)

What was tied to Cameroon, and what replaces it:

| Before                                                                                                     | After                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENING_COUNTRIES = { CM: XAF }` in `accounts.policy.ts`                                                  | Table `app.countries` (code, currency, time zone, opening allowed), migration 0025, seeded `CM / XAF / Africa/Douala`                                                                                      |
| The customer app and the Business portal sent `country: 'CM'`                                              | `GET /v1/countries` (public); the app chooses the only open country itself, or asks when there are several; the portal shows a list                                                                        |
| `Africa/Douala` for limits, agent point days and tontine dates                                             | The time zone of the account's country (`app.account_time_zone`), of the agent's country, of the group's country (`app.group_today`; a group takes its creator's country)                                  |
| `Africa/Douala` for the journal business date, the ledger check, the dashboard and revenue                 | `app.platform_settings.accounting_time_zone` (the operating entity's day; one value, seeded `Africa/Douala`). The operations portal shows dates in `NEXT_PUBLIC_ACCOUNTING_TIME_ZONE`, which must match it |
| `z.literal('CM')` / `z.literal('XAF')` in fee, tax and reconciliation requests                             | Any configured country and currency, checked against the tables before a request is prepared; foreign keys from every country column                                                                       |
| Placeholder payment and agent limits keyed by currency (a new XAF country would have inherited Cameroon's) | Keyed by country and currency (`CM:XAF`): a new country has no limits, so nothing can be debited there until DEC-07 gives its values                                                                       |
| XAF-only formatting and amount entry                                                                       | Every currency with its ISO 4217 decimals, never through a float; the agent till and the Business portal type amounts in the till's or organization's currency                                             |

Choices made while building it (deviations from the plan above, owner to confirm):

- A country is added or opened by a reviewed migration (like feature flags), not yet by a
  two-person request in the operations portal. The table is read-only for the application role.
  Superseded by ADR-0027: the operations portal now does it with a two-person request.
- The ledger check runs once per accounting day of the operating entity, not per country: the
  ledger belongs to one legal entity (DEC-05). A second entity would get its own settings.

No fee, tax, limit or KYC value was added: a country without approved rules answers
`PRICING_NOT_CONFIGURED` (tested with a test-only country `ZZ` in `tests/financial/src/countries.spec.ts`,
which also checks that limit periods follow that country's day).

## Consequences

- Renaming the brand is a change of settings and a rebuild, not of code. Domains already were.
- Choosing the bank (DEC-05) adds one connector; choosing a host (DEC-16) adds deployment files.
- Opening a new country is a two-person request in the operations portal (ADR-0027), then approved fee, tax and limit rules
  for it (DEC-07/08/09). Until those exist, nothing can be paid there.
