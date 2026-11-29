# @aurelius/security

Passkeys of the mobile apps (spec ch. 6):

- `src/passkey.ts`: the provider interface and the WebAuthn JSON shapes;
- `src/native-passkey.ts`: the phone's platform passkey (needs our domain's association files);
- `src/simulated-passkey.ts`: SIMULATION only, a software ES256 key in the secure store. It refuses
  `APP_ENV=production`, and the API refuses its origins (`aurelius-sim://customer-mobile`,
  `aurelius-sim://agent-mobile`) in production.

The PIN verifier lives in the API (`services/api`), never on a phone.
