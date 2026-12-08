# ADR-0026 — Names, partners, hosting and countries are configuration

Status: accepted for step 1 (this change); step 2 is a plan awaiting the owner's approval.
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

## Still tied to Cameroon (step 2)

These are not hidden: each is already a labeled placeholder in `docs/decisions/README.md`.

1. Opening countries: `OPENING_COUNTRIES = { CM: XAF }` in `services/api/src/accounts/accounts.policy.ts`.
2. The customer app and the Business portal send `country: 'CM'` when opening an account or an
   organization (`apps/customer-mobile/src/api/client.ts`, `apps/business-web/app/organizations/page.tsx`).
3. Business day and limit periods in `Africa/Douala`, written in `payments.policy.ts`,
   `operations.policy.ts`, `groups.service.ts`, `authorization.service.ts`, `dashboard.service.ts`,
   `revenue.service.ts`, `services/workers/src/ledger-check.ts` and the tontine SQL functions
   (migration 0011).
4. Currency XAF written in the operations portal's pricing forms, the finance and operations
   request schemas (`z.literal('XAF')`, `z.literal('CM')`), the dashboard's cash indicator, the
   agent deposit screen and the money formatter (`packages/ui/src/money.ts` knows only XAF).
5. Only XAF in `ledger.currencies` (waiting on DEC-11).

## Step 2 plan (needs the owner's approval: it touches limits and money)

- A `app.countries` table (code, currency, time zone, opening allowed, status), seeded with
  `CM / XAF / Africa/Douala`. Adding a country is a two-person request in the operations portal
  (prepared by COMPLIANCE, approved by FINANCE), like fee and tax rules. No country is added by
  this work, and no fee, tax, limit or KYC value is invented for one: a country without approved
  rules answers `PRICING_NOT_CONFIGURED`, as today.
- `GET /v1/countries` (public, read-only); the apps show the list instead of sending `CM`.
- The business day follows the time zone of the account's country (limits, tontine dates);
  the daily ledger check runs per country. Concurrency and limit tests in `tests/financial` are
  repeated for a second, test-only country.
- Request schemas accept any currency present in `ledger.currencies`; the money formatter reads
  decimals and symbol from a currency list instead of knowing only XAF.
- A new currency stays a migration with its decimals (DEC-11), never a free-text input.

## Consequences

- Renaming the brand is a change of settings and a rebuild, not of code. Domains already were.
- Choosing the bank (DEC-05) adds one connector; choosing a host (DEC-16) adds deployment files.
- Until step 2, opening an account outside Cameroon is refused by the server (placeholder).
