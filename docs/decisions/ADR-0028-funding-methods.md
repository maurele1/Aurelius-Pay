# ADR-0028 — Funding methods per country (diaspora plan, step 1)

Status: accepted (the owner chose the five-step diaspora plan on 2026-12-08; this is step 1).
Date: 2026-12-08
Spec: ch. 12 (diaspora and external connections), 4 (two-person rule), 19 (secrets), 22 (emergency
stop), 27 (DEC-11).

## Context

The owner asked whether the app needs settings for Visa, Mastercard, Apple Pay, PayPal, Orange
Money, MTN MoMo and others for transfers from the diaspora. The plan (Claude Doc "Plan — Paiements
de la diaspora", 2026-12-08) found that the spec describes six external circuits (ch. 12) but the
code had none: no card, no mobile money, only XAF. DEC-11 (first corridor and providers) is open, so
every provider stays SIMULATED. The plan has five steps, one pull request each:

1. this base: funding methods per country, connectors, circuits;
2. top-up by MTN MoMo and Orange Money;
3. top-up by card (Visa, Mastercard, Apple Pay, Google Pay through the acquirer's hosted page);
4. inbound transfer through a licensed corridor partner, with a two-currency quote;
5. diaspora screens (send to Cameroon, pay a relative's bill).

## Decisions

1. **A funding method is a row per country** in `app.funding_methods` (migration 0027): `MTN_MOMO`,
   `ORANGE_MONEY`, `CARD` or `CORRIDOR_PARTNER`, the connector that serves it, the provider's name
   for staff, and whether it is open. Nothing in the code names a provider for a country (same rule
   as countries, ADR-0026). Apple Pay and Google Pay are ways to present a card, not methods of
   their own. PayPal is not a method: no official source confirms receiving with PayPal in
   Cameroon; Xoom could only come in as a corridor partner (step 4).
2. **Every method starts closed.** Cameroon gets the four methods, all `SIMULATED` and closed.
3. **Opening, closing or changing a method is a `FUNDING_METHOD_CHANGE` two-person request**:
   COMPLIANCE prepares, FINANCE approves, never the initiator (spec ch. 4), like `COUNTRY_CHANGE`
   (ADR-0027). The database refuses any other change by the application role and checks that the
   row is exactly what was approved; an append-only history is written by the database. One pending
   request per country and method.
4. **A connector is code, a key is a secret.** `FundingConnector` (`services/api/src/funding/`)
   starts a collection and verifies a provider's signed notice. Only a verified notice will credit
   an account (spec ch. 12: a browser redirection is never a confirmation). Card data never reaches
   the API. Provider keys live in the secret manager, never in the database or the code.
5. **The simulated connector** refuses `APP_ENV=production`, flags `simulation: true`, and signs
   its notices with HMAC-SHA256 under `SIMULATED_FUNDING_KEY` (refused in production, distinct from
   the other keys). In production the API refuses to start while an open method has no usable
   connector, and the portal refuses to prepare an open method on the simulated connector.
6. **Three new circuits for the emergency stop**: `MOBILE_MONEY_TOPUP`, `CARD_TOPUP`,
   `INBOUND_TRANSFER`. They start open and are used by steps 2 to 4.
7. **Customers read the open methods** of a country at `GET /v1/funding-methods?country=CM`
   (public, like `GET /v1/countries`): method, provider name, simulation. Today the list is empty.

No fee, tax, limit, FX rate or KYC value is added. Step 2 onwards answers `PRICING_NOT_CONFIGURED`
until rules exist.

## Consequences

- Choosing a provider under DEC-11 means: build its connector (a new name in `FUNDING_CONNECTORS`),
  store its keys in the secret manager, then open the method with two people. No migration.
- A second country gets its own rows by migration or request; nothing it inherits from Cameroon.
