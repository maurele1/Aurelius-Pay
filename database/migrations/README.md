# database/migrations

Numbered SQL files (`0001_name.sql`), applied in order, each in its own transaction, by
`services/api/src/database/migrate.ts` (`pnpm db:migrate`). Run them as the schema owner.

- Never edit a migration that has been applied: the runner refuses to start. Write a new one.
- Grants live in the migrations. The application role `aurelius_app` is `NOLOGIN`; each environment
  grants it to a login user whose password comes from the secret manager.

| File                                | Content                                                                                                                          |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `0001_ledger.sql`                   | Double-entry ledger, balance projection, holds, integrity triggers, grants (ADR-0001)                                            |
| `0002_identity_access_accounts.sql` | Users, passkeys, sessions, PIN verifiers, backup codes, recovery, payment accounts, account numbers, lifecycle, audit (ADR-0002) |
