# AURELIUS PAY

Application de paiement pour les résidents du Cameroun et la diaspora.
Le cahier des charges (`docs/spec/`) est la référence. Les règles de travail sont dans `CLAUDE.md`,
les phases dans `docs/BUILD_PLAN.md`, les décisions ouvertes dans `docs/decisions/README.md`.

> Étape actuelle : **Phase 2 (identité, comptes, PIN, passkeys)**. Aucun vrai partenaire (banque, mobile money, facturier…)
> n'est connecté. Tous les connecteurs futurs seront simulés et refuseront de démarrer en production.

## 1. Outils à installer (une fois)

- Node.js 22 LTS (`.nvmrc`)
- pnpm 10 : `npm install -g pnpm` (ou `corepack enable`)
- Docker Desktop (pour PostgreSQL et Redis)
- Git

## 2. Démarrer en local

```bash
pnpm install                 # installe toutes les dépendances du monorepo
cp .env.example .env         # valeurs de développement, jamais de vrais secrets
# puis remplir PIN_PEPPER et PAYMENT_LINK_KEY dans .env, chacun avec : openssl rand -base64 32
docker compose up -d --wait  # PostgreSQL 17 (port 5432) + Redis 7 (port 6379)
pnpm db:migrate              # crée les tables (registre, identité, paiements)
pnpm db:seed                 # barème FICTIF de frais et taxe (refusé en production)
pnpm dev:api                 # API NestJS sur http://localhost:3000
pnpm --filter @aurelius/workers dev   # worker des notifications (SIMULATION)
```

Vérifier que l'API répond :

```bash
curl -i http://localhost:3000/v1/health
# {"status":"ok","service":"aurelius-pay-api","environment":"development","time":"..."}
```

Chaque réponse porte un en-tête `X-Correlation-Id` (cahier des charges ch. 18).

Arrêter la base : `docker compose down` (ajouter `-v` pour effacer les données locales).

## 3. Commandes utiles

| Commande            | Effet                                  |
| ------------------- | -------------------------------------- |
| `pnpm lint`         | ESLint sur tout le dépôt               |
| `pnpm format`       | Formate le code avec Prettier          |
| `pnpm format:check` | Vérifie le formatage sans modifier     |
| `pnpm typecheck`    | TypeScript strict, sans compiler       |
| `pnpm test`         | Lance tous les tests (Vitest)          |
| `pnpm build`        | Compile l'API dans `services/api/dist` |

La CI GitHub (`.github/workflows/ci.yml`) lance formatage, lint, typecheck, tests et build sur
chaque pull request et sur `main`.

## 4. Organisation du dépôt (cahier des charges ch. 19)

| Chemin                 | Contenu                                      | État         |
| ---------------------- | -------------------------------------------- | ------------ |
| `services/api`         | API NestJS, monolithe modulaire              | `/v1/health` |
| `services/workers`     | Tâches asynchrones (outbox, notifications)   | Phase 3      |
| `apps/customer-mobile` | App des particuliers (Expo)                  | Phase 4      |
| `apps/agent-mobile`    | App des agents (Expo)                        | Phase 6      |
| `apps/business-web`    | Portail entreprises (Next.js)                | Phase 5      |
| `apps/operations-web`  | Administration interne séparée (Next.js)     | Phase 8      |
| `packages/contracts`   | Contrat OpenAPI et types partagés            | `/v1/health` |
| `packages/ui`          | Composants et traductions FR/EN              | Phase 4      |
| `packages/security`    | Authentificateurs et utilitaires de sécurité | Phase 2      |
| `database/migrations`  | Schéma, contraintes, droits                  | Phase 1      |
| `infrastructure`       | Environnements et déploiements               | DEC-16       |
| `tests/financial`      | Invariants du registre, concurrence          | Phase 1      |
| `tests/contracts`      | Tests de contrat API et prestataires         |              |
| `tests/e2e`            | Parcours complets par rôle                   |              |
| `docs/decisions`       | Registre des décisions DEC-01…DEC-20         |              |
| `docs/runbooks`        | Procédures d'exploitation                    |              |

## 5. Choix techniques de la Phase 0

- **TypeScript 6** en mode strict (`tsconfig.base.json`), modules ES (`NodeNext`).
- **NestJS 12** (dernière version, ESM uniquement), servi sous le préfixe `/v1`.
- **Vitest** pour les tests, avec SWC pour les décorateurs NestJS.
- `APP_ENV` doit valoir `development`, `test`, `staging` ou `production` ; toute autre valeur
  empêche l'API de démarrer.

## 6. Registre comptable (Phase 1)

Le registre en partie double est la seule autorité sur les soldes. Les règles sont imposées par
PostgreSQL lui-même (voir `docs/decisions/ADR-0001-ledger.md`) :

- chaque transaction a au moins 2 lignes et des débits égaux aux crédits ;
- les écritures ne peuvent être ni modifiées ni supprimées ; une correction est une nouvelle écriture liée ;
- un solde client ne devient jamais négatif ; deux débits simultanés ne peuvent pas dépenser le même argent ;
- l'API agit avec le rôle `aurelius_app`, qui ne peut écrire qu'en appelant les fonctions contrôlées.

Le service `LedgerService` (`services/api/src/ledger`) est interne : aucune route HTTP n'expose le
registre. Les modules de paiement l'utiliseront à partir de la Phase 3.

## 7. Identité, connexion et PIN (Phase 2)

- Inscription sans téléphone ni SMS : langue, pays (CM pour l'instant) et conditions acceptées.
- Connexion par passkey (WebAuthn) : le serveur vérifie lui-même chaque signature.
- PIN de paiement à 6 chiffres : codes trop simples refusés, stockage argon2id avec poivre secret,
  verrouillage progressif après 5 échecs.
- Récupération sans SMS : 10 codes de secours à usage unique, sinon examen humain.
- Numéro de compte `APCM…` avec chiffres de contrôle, jamais réutilisé.
- Le KYC est **simulé** (indicateur `simulation: true`) et refuse de démarrer en production.

Détails : `docs/decisions/ADR-0002-identity-access.md`. Les valeurs provisoires (durées, verrouillage)
sont listées dans `docs/decisions/README.md`.

## 8. Paiements entre comptes AURELIUS (Phase 3)

Parcours : recherche du bénéficiaire, devis calculé par le serveur, ordre, PIN, passkey, puis
débit, crédit, frais et taxes écrits ensemble dans le registre.

- Frais et taxes : règles versionnées en base, validées par deux personnes différentes, jamais
  modifiables après création. Sans règle applicable, l'opération est refusée
  (`PRICING_NOT_CONFIGURED`), jamais facturée à zéro par défaut.
- Le barème actuel est **fictif** (1 % de frais, taxe de 10 % sur les frais) : marqué `simulation`,
  ignoré en production, et l'API refuse d'y démarrer tant qu'il est actif.
- Chaque débit exige le PIN et une passkey, liés à ce devis précis et utilisables une seule fois.
- `Idempotency-Key` obligatoire sur chaque création financière.
- Limites cumulées et règles de risque simples (renforcer, examiner avec fonds réservés), valeurs
  provisoires.
- Les notifications passent par une table outbox ; le worker est **simulé** et n'envoie rien.

- Un examen non tranché avant la fin de la réserve (72 h, provisoire) expire et libère les fonds.
- Historique du compte (envoyés et reçus), limites et favoris : `docs/decisions/ADR-0004-customer-app-api.md`.

Détails : `docs/decisions/ADR-0003-payments.md`. Valeurs provisoires : `docs/decisions/README.md`.
