# Security review — Phase 9

- Date: 2026-11-30. Code at `main` after PR 19 (`c35dd37`), plus the fixes in this PR.
- Spec: ch. 6 (identity, sessions, recovery), ch. 16 (risk, minimum technical measures,
  independent verification), ch. 25 (TC-G06).
- Standards: a selection of OWASP ASVS 4.0.3, level 2, for the API and the two web portals, and
  OWASP MASVS 2 for the customer and agent apps.

> **What this is not.** Spec ch. 16 asks for an independent team to review the architecture,
> authorizations, retries, recovery and integrations. This review was made by the same tool that
> wrote the code, so it is a self-review. It does not replace the independent review or the
> penetration test (TC-G06), and it does not replace a review of the mobile apps on real
> devices. No real partner, key manager or hosting exists yet, so those parts are not covered.

## Method

1. Read every public route and the shared security code:
   - the access guard;
   - sessions;
   - WebAuthn;
   - PIN;
   - recovery;
   - device links;
   - the error filter;
   - configuration;
   - the money and permission guards in the database.
2. Checked object-level access on the routes that take an id, by reading the queries; the
   existing e2e suites (`permissions`, `organizations`, `queues`, …) test it as well.
3. Searched for string-built SQL, HTML injection sinks, logging of request data and
   client-side storage of tokens.
4. Tools:
   - `pnpm audit`;
   - a search for secrets in the whole git history;
   - the existing test that no PIN appears in responses, logs or stored rows
     (`tests/e2e/src/payments-security.spec.ts`).

Severity scale:

- **Critical**: money or an identity can be taken without user action.
- **High**: a requirement of the spec or of ASVS L2 that protects funds or identities is missing.
- **Medium**: weakens a defence; needs another flaw to cause harm.
- **Low**: hygiene.

## Results

Nothing critical was found. The two high findings are fixed in this PR, with tests. Two medium
findings are fixed because they were small; the other two, and the low ones, are listed with a
proposal, and Marc decides which to fix.

Update (PR 22, 2026-11-30): Marc asked to fix the five low findings. L-1, L-3, L-4 and L-5 are
fixed with tests; L-2 is prepared in the apps and becomes effective once the domain is chosen
(DEC-01). See "Fixes of the low findings" below.

| ID  | Severity | Finding                                                                                                                                                                                                                                                                                                                                                                                                                    | State                                                                                                                   |
| --- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| H-1 | High     | The account holder was never told of a sensitive change: a recovery request or a completed recovery, a passkey added or removed, a PIN changed, reset, locked or blocked, a stolen refresh token reused. Spec ch. 6 requires these notices ("Notifier les changements sensibles…", "notifier le titulaire"); ASVS V2.2.3, V2.5.x. Without them, an account takeover by a forged identity review goes unseen by the victim. | **Fixed**                                                                                                               |
| H-2 | High     | The public endpoints were not rate limited: sign-up, passkey login options and login, refresh, device-link redeem, recovery (the identity-review recovery had no limit at all), the recovery token, evidence and status. Spec ch. 16 lists "limitation des appels" as a minimum; ASVS V2.2.1, V11.1.4. A script could flood the support queue with recovery cases for any account number, or fill the challenge table.     | **Fixed**                                                                                                               |
| M-1 | Medium   | API answers carried no `Cache-Control: no-store`, `nosniff` or HSTS header; an intermediary cache could keep a token, a balance or personal data (ASVS V8.1.1, V14.4).                                                                                                                                                                                                                                                     | **Fixed**                                                                                                               |
| M-2 | Medium   | In production, a WebAuthn origin over plain http was accepted by the configuration (ASVS V9.1.1).                                                                                                                                                                                                                                                                                                                          | **Fixed**                                                                                                               |
| M-3 | Medium   | The mobile apps allowed the Android backup of their data (Expo's default), and their secure store items could be restored to another device (MASVS-STORAGE-1).                                                                                                                                                                                                                                                             | **Fixed**                                                                                                               |
| M-4 | Medium   | Expired passkey challenges were never deleted, so the table grows with every login attempt.                                                                                                                                                                                                                                                                                                                                | **Fixed** (worker purge, hourly)                                                                                        |
| L-1 | Low      | No protection against screenshots or the app switcher on the PIN, receipt and balance screens (MASVS-PLATFORM-3).                                                                                                                                                                                                                                                                                                          | **Fixed** (PR 22): app-wide capture block and app-switcher blur                                                         |
| L-2 | Low      | The apps use custom URL schemes (`aurelius://`, `aurelius-agent://`) that another app could also claim. Payment links carry a signed id only, so nothing secret leaks, but a link could open the wrong app.                                                                                                                                                                                                                | **Prepared** (PR 22): verified links from `APP_LINK_DOMAIN`, required in production; the domain itself waits for DEC-01 |
| L-3 | Low      | A recovery case accepts evidence and answers its status from its id alone; the id is random, but it is also seen by staff.                                                                                                                                                                                                                                                                                                 | **Fixed** (PR 22): the case secret is required                                                                          |
| L-4 | Low      | The PIN verifier stores its pepper version, but verification always uses the current pepper: rotating the pepper would invalidate every PIN.                                                                                                                                                                                                                                                                               | **Fixed** (PR 22): previous pepper kept, PIN re-derived on first use                                                    |
| L-5 | Low      | A voluntary PIN change checks the current PIN and writes the new one in two transactions; two changes at once could both pass. Harmless: both need the current PIN.                                                                                                                                                                                                                                                        | **Fixed** (PR 22): one transaction                                                                                      |
| I-1 | Info     | `pnpm audit`: 0 critical, 0 high, 4 moderate (`glob`, `minimatch`), only in Expo and Jest build tooling of the mobile apps, never in the API at run time.                                                                                                                                                                                                                                                                  | Watch: upgrade with the next Expo SDK.                                                                                  |
| I-2 | Info     | No secret found in the code or the git history; the only keys in tests are test-only constants.                                                                                                                                                                                                                                                                                                                            | —                                                                                                                       |

## The fixes

- **H-1 Security notices**:
  - Migration `0015_hardening.sql` adds a trigger on `app.audit_events`. Each sensitive audited action queues a `security.notice` outbox event for the holder, in the same transaction as the action.
  - The event carries the user id, a notice code and the time. It never carries a secret, an amount or a name, so a locked screen shows nothing sensitive.
  - Notice codes:
    - `RECOVERY_REQUESTED`, `RECOVERY_APPROVED`, `RECOVERY_COMPLETED`;
    - `PASSKEY_ADDED`, `PASSKEY_REVOKED`;
    - `PIN_CHANGED`, `PIN_RESET`, `PIN_LOCKED`, `PIN_BLOCKED`;
    - `BACKUP_CODES_ISSUED`, `SESSIONS_REVOKED`.
  - Opening an identity-review recovery now records `RECOVERY_REQUESTED` when the number belongs to an account. The answer stays the same either way.
  - The notification connector is still simulated (DEC-11), so nothing is sent yet.
- **H-2 Rate limits**:
  - The access guard counts every call to a public endpoint per client address, per minute, in PostgreSQL (`app.rate_hit`), so all API instances share the counts. The placeholder limit is 30 per minute.
  - The client address comes from `TRUST_PROXY_HOPS` trusted proxies only (default 0, the socket address).
  - The health probe is not counted.
  - Identity-review recovery is also limited to 3 cases per account number per day. The count applies whether or not the number exists, so the answer still reveals nothing.
  - A refused call answers `RATE_LIMITED` (429) with `details.retry_after_seconds`.
- **M-1 Headers**: every API answer sends these headers:
  - `Cache-Control: no-store`;
  - `X-Content-Type-Options: nosniff`;
  - `Strict-Transport-Security`;
  - `Referrer-Policy: no-referrer`.
- **M-2 https origins**: with `APP_ENV=production`, every WebAuthn origin must be `https://` or an Android app signature (`android:apk-key-hash:`).
- **M-3 Mobile storage**:
  - Both apps set `android.allowBackup: false`.
  - The secure store uses `WHEN_UNLOCKED_THIS_DEVICE_ONLY`, so tokens and keys never move to another device.
- **M-4 Purge**: the worker calls `app.purge_expired()` every hour. It deletes rate windows and passkey challenges older than a day.
- **Tests**:
  - `tests/e2e/src/hardening.spec.ts`:
    - notices on a PIN change, a lock and a recovery request, with no data but the code;
    - per-endpoint and per-client limits;
    - the per-number recovery limit for an existing and an unknown number;
    - the headers.
  - `services/api/src/config.spec.ts`: the https origins in production, and the new settings.

## Fixes of the low findings (PR 22)

- **L-1 Screen capture**: both mobile apps call `useScreenProtection()` in their root layout
  (`src/screen-protection.ts`). Every screen shows a balance, a PIN pad, a receipt or an account
  number, so the protection is app-wide rather than per screen:
  - screenshots and screen recording are blocked (`FLAG_SECURE` on Android, which also blanks the
    recent-apps preview);
  - iOS blurs the app-switcher preview;
  - the protection uses its own key, so no screen can lift it when it closes.
- **L-2 Verified links**: `app.config.ts` of both apps reads `APP_LINK_DOMAIN` at build time and then
  declares iOS universal links and passkey credentials (`applinks:`, `webcredentials:`) and verified
  Android App Links (`autoVerify`). A production build refuses to start without it. Still to do once
  the domain exists (DEC-01): publish `apple-app-site-association` and `assetlinks.json` with the
  team id and signing-key fingerprints, and test on real phones.
- **L-3 Recovery case secret**: adding evidence needs `case_secret` in the body, and the status
  needs it in the `X-Recovery-Case-Secret` header (never in the URL). A wrong or missing secret
  gets the same 404 as an unknown case. OpenAPI 0.18.0.
- **L-4 Pepper rotation**: `PIN_PEPPER_PREVIOUS` and `PIN_PEPPER_PREVIOUS_VERSION` keep the previous
  pepper during a rotation. A PIN is checked with the pepper of its own version and, once correct,
  re-derived with the current pepper; its verifier version stays, so pending payment proofs remain
  valid. Backup codes are checked under both peppers. An unknown version fails closed (server
  error) and is not counted as a failed attempt. Runbook: `docs/runbooks/pin-pepper-rotation.md`.
- **L-5 PIN change**: the check of the current PIN and the write of the new one happen in one
  transaction on the locked row, so of two changes at once only one passes.
- **Tests**:
  - `tests/e2e/src/pin-rotation.spec.ts`: rotation, re-derivation, fail-closed, backup codes, and
    two concurrent PIN changes;
  - `tests/e2e/src/recovery.spec.ts`: evidence and status without or with a wrong secret;
  - `services/api/src/config.spec.ts`: the previous pepper settings;
  - `apps/*/src/screen-protection.test.tsx` and `apps/*/src/app-config.test.ts`.

## ASVS L2 — selection and status

| Chapter            | What we checked                                                                                                                                                                                                                                                                                                              | Status                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| V1 Architecture    | Two-person rule, ledger authority and money guards in the database; separate operations app and sessions.                                                                                                                                                                                                                    | Pass (independent review still required) |
| V2 Authentication  | No SMS. Passkeys:<br>• user verification required;<br>• single-use expiring challenges;<br>• origin and RP id checked;<br>• counter kept.<br>PIN as argon2id with a pepper, per-user escalating lockout. Recovery by backup code or a two-person identity review. Notices to the holder (H-1) and limits (H-2) were missing. | Pass after fixes                         |
| V3 Sessions        | Short access tokens. Refresh rotation with family revocation on reuse. Audience bound to the verified origin. Operations: 15 min idle, 8 h at most. Revoked with the passkey.                                                                                                                                                | Pass                                     |
| V4 Access control  | Deny by default (a route without `@Access` is refused). Object checks in every service query. Roles and the two-person rule enforced again in the database.                                                                                                                                                                  | Pass (sampled; e2e suites)               |
| V5 Validation      | Every body, query and id parsed with strict `zod` schemas. Parameterized SQL only (string-built SQL uses constants). React escaping, no `dangerouslySetInnerHTML`. CSV export protected against formulas.                                                                                                                    | Pass                                     |
| V6 Cryptography    | Random tokens from `crypto`, stored as hashes. HMAC keys of at least 32 bytes, distinct, required. Constant-time comparisons. Payment-link signatures in canonical form only (fixed in PR 19).                                                                                                                               | Pass. Key manager not yet chosen         |
| V7 Errors and logs | Error codes from spec ch. 18. No internal message to the client. 5xx logs only the class and correlation id. Audit trail append-only, with views and exports audited.                                                                                                                                                        | Pass                                     |
| V8 Data protection | PIN, tokens and document numbers never logged. Portals keep tokens in memory only. `no-store` was missing (M-1).                                                                                                                                                                                                             | Pass after fix                           |
| V9 Communications  | https enforced for the portals' API URL and the apps' API URL in production. Passkey origins were not (M-2). TLS itself ends at the hosting, not chosen yet.                                                                                                                                                                 | Pass after fix                           |
| V11 Business logic | Idempotency keys, no check-then-debit, concurrency tests in `tests/financial`. Rate limits (H-2).                                                                                                                                                                                                                            | Pass after fix                           |
| V13 API            | Same-origin portals (no CORS). Bearer tokens, so no CSRF. OpenAPI kept in sync (0.18.0).                                                                                                                                                                                                                                     | Pass                                     |
| V14 Configuration  | Fail-fast configuration. Simulated connectors and keys refused in production. Portal CSP and frame-ancestors. Dependencies audited (I-1).                                                                                                                                                                                    | Pass                                     |

Not selected (no such feature yet): V10 (malicious code, covered by the dependency audit only),
V12 (file uploads: evidence is text only).

## MASVS — customer and agent apps

| Group      | What we checked                                                                                                                       | Status                                |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| STORAGE    | Tokens and simulated keys in the system secure store only. No PIN kept after use. Backup and device migration were possible (M-3).    | Pass after fix                        |
| CRYPTO     | Random bytes from `expo-crypto`. In production, the platform passkey only; the simulated passkey is refused by the API in production. | Pass                                  |
| AUTH       | Passkey login. PIN for every debit, checked by the server. Biometrics never replace the PIN.                                          | Pass                                  |
| NETWORK    | https API URL required in production builds. Certificate pinning not used; decide with the hosting.                                   | Pass. Pinning to decide               |
| PLATFORM   | Screen capture blocked app-wide (L-1). Verified links ready, waiting for the domain (L-2).                                            | Pass after fixes (L-2 needs DEC-01)   |
| CODE       | No secret in the bundle (config holds URLs only). Dependencies audited (I-1).                                                         | Pass                                  |
| RESILIENCE | No root or jailbreak detection. The spec treats it as one signal among others, never a replacement for server checks.                 | Not in scope for the simulation stage |

## Still missing (outside this review)

- An independent review and a penetration test (spec ch. 16, TC-G06).
- A key manager, key rotation and the hosting's TLS and WAF (DEC choices still open).
- Real notification delivery (DEC-11): notices are queued and recorded, not sent.
- A review of the store builds on real phones (passkeys, verified links, screenshot protection).
