# Mobile builds (EAS)

`apps/customer-mobile/eas.json` and `apps/agent-mobile/eas.json` define three build profiles.
They choose no store account, no domain and no minimum OS version (DEC-01, DEC-14 still open).

| Profile       | `APP_ENV`     | Distribution          | Use                                     |
| ------------- | ------------- | --------------------- | --------------------------------------- |
| `development` | `development` | internal, simulator   | local work against the simulated API    |
| `preview`     | `staging`     | internal (APK/ad hoc) | pilot testers, staging API              |
| `production`  | `production`  | stores                | only once DEC-01 and DEC-05 are decided |

Before the first build, the owner of the Expo account runs `eas init` in each app folder (it
writes the project id) and sets these EAS environment variables per environment, never in git:

- `EXPO_PUBLIC_API_URL`: https URL of the API (required for `production`).
- `APP_LINK_DOMAIN`: the verified-links and passkeys domain (required for `production`, DEC-01).

`app.config.ts` refuses a production build without them, and a production build refuses the
simulated passkey. Store submission (`eas submit`) needs the store accounts, which are not set up.
