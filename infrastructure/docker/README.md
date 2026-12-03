# Container images

One image per deployable, built from the repository root. Hosting, registry, regions and data
transfers are still open (DEC-16): these files choose none of them.

| Image             | Dockerfile           | Port | Notes                                           |
| ----------------- | -------------------- | ---- | ----------------------------------------------- |
| API               | `api.Dockerfile`     | 3000 | Migrations: `node dist/database/migrate-cli.js` |
| Workers           | `workers.Dockerfile` | —    | One process: outbox, timeouts, ledger check     |
| Business portal   | `web.Dockerfile`     | 3001 | `--build-arg APP=business-web`                  |
| Operations portal | `web.Dockerfile`     | 3002 | `--build-arg APP=operations-web`                |

Rules:

- No secret in an image. `PIN_PEPPER`, `PAYMENT_LINK_KEY` and `DATABASE_URL` come from the secret
  manager at run time.
- The images run as the unprivileged `node` user.
- With `APP_ENV=production`, the API and workers refuse to start while a simulated connector or a
  placeholder price is active: the image does not change that.
- Migrations run as a separate step with the schema owner role, before the new API version. A
  migration that moves money is reviewed and stays compatible with the previous version during
  the rollout (spec ch. 22).

The CI builds the four images on every change (`images` job) without pushing them anywhere.
