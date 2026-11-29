# ADR-0010 — The agent app and the customer's cash screens

- Status: accepted (Phase 6 plan approved by Marc, 2026-11-29: decision 4, PR 12)
- Spec: ch. 3 (screens and their five states), 6, 11 ("Dépôt d'espèces", "Retrait d'espèces",
  "Coupure pendant un retrait"), 23, 25 (TC-C02, C03, C04, C07, C08, C09, F05)
- Scope: Phase 6 part 3 of 3.

## Decisions

1. **A separate app, `apps/agent-mobile` (Expo).** Its passkey opens AGENT sessions only (ADR-0008).
   The phone is linked from the customer app (Mon compte → Lier un téléphone agent): a one-time
   code with `audience: AGENT`, redeemed in the agent app, which then creates its own passkey.
   A code for the Business portal is refused by the app before any passkey is created. Outside
   production the passkey is SIMULATED (`aurelius-sim://agent-mobile`) and every screen shows
   SIMULATION.
2. **Shared code in packages.** The components, the five screen states, the PIN pad, money and the
   account number check, and the API session (access token in memory, refresh token in the secure
   store) move to `@aurelius/ui`; the passkeys to `@aurelius/security`. Both apps compile them
   from source. Translations stay in each app; the shared components use `common.*`, `pin.*` and
   `errors.*`, which each app's i18n test checks.
3. **Finding the till again.** `GET /agent-tills?status=OPEN` lists the operator's own tills (20 at
   most, newest first), so the app reopens on the open till after a restart. Read only; another
   member of the agent does not see them in this list (owners and supervisors still read a till by
   its id).
4. **Deposit at the counter.** Number and amount, the server's quote (verified short name, masked
   number, cash to receive, fictional commission), the operator confirms it counted the cash, then
   its own PIN and the phone's passkey. The customer's PIN is never asked (TC-C07). When the answer
   is lost the app does not show the PIN pad again: it resends the same body with the same
   Idempotency-Key, so the customer is credited once (TC-C08).
5. **Withdrawal at the counter.** The operator picks the withdrawal waiting at its point (short name,
   masked number, cash) and types the customer's code, or scans its QR. After a refusal the scanner
   stops until the operator asks to scan again, so a code is never presented in a loop. Then
   "start the handover" and "the customer received the cash". A doubt is reported as a
   `CASH_DELIVERY_UNCERTAIN` case; the app then offers no further step (TC-C04).
6. **Customer app.** Withdraw: point (by city), amount, quote (fee and taxes on top, the total
   reserved then debited after the handover), PIN and passkey; the code and its QR are shown once,
   in memory only, with screen capture blocked. A lost answer resends the same request; the replay
   cannot show the code again, so the screen says to cancel and start again. The customer can
   cancel until the handover starts, and report cash not received after (`CASH_NOT_RECEIVED`,
   funds stay reserved). Deposit: the account number, the open points, and a reminder that a
   deposit never needs the PIN. A withdrawal in the history opens its screen.

## Consequences

- No new error code. The new route is read only and changes no money rule.
- Native passkeys (`react-native-passkey`) still need the domain association files before a store
  build; until then both apps run with the SIMULATED passkey outside production only.
