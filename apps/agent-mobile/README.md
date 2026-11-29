# apps/agent-mobile

The agent app (spec ch. 11; ADR-0008, ADR-0009), React Native + Expo, separate from the customer
app: its passkey opens **AGENT** sessions only, which open the cash routes and nothing else.

- **Link this phone.** In the customer app: Mon compte → Lier un téléphone agent. The one-time code
  typed here lets this phone create its own passkey.
- **Till.** The operator chooses one of its agent points and opens its till with the cash counted.
  Counts (interim, closing) are declarations; the server computes the expected cash.
- **Deposit.** The customer's account number and the amount, the quote (verified short name and
  masked number), the cash counted, then the **operator's** PIN and this phone's passkey. The
  customer's PIN is never asked here.
- **Withdrawal.** Started by the customer in the customer app only. Here the operator picks the
  withdrawal (or scans its QR), types the customer's code, starts the handover, then confirms the
  cash was handed over. A doubt is reported as a case; the funds stay reserved.

Outside production the passkey is SIMULATED (`aurelius-sim://agent-mobile`, refused by the API in
production) and every screen shows SIMULATION.

```
pnpm --filter @aurelius/agent-mobile start   # Expo
pnpm --filter @aurelius/agent-mobile test    # jest-expo, API faked in memory
```
