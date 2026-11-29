# ADR-0001 — Ledger design and concurrency control

- Status: accepted (Phase 1 plan approved by Marc, 2026-11-29)
- Spec: ch. 15 (ledger, holds, concurrency), ch. 17 (data model), CLAUDE.md money rules

## Decision

1. **The database enforces the money rules.** `database/migrations/0001_ledger.sql` defines:
   - a deferred constraint trigger that rejects, at COMMIT, any journal transaction with fewer than
     2 lines or with debits ≠ credits;
   - composite foreign keys so every line matches the currency and legal entity of its account and
     transaction; `amount_minor BIGINT CHECK (> 0)`;
   - append-only triggers on `journal_transactions` and `journal_entries` (UPDATE, DELETE, TRUNCATE
     fail for every role, including the owner) — corrections are new transactions linked with
     `corrects_transaction_id` and a reason;
   - a balance projection (`account_balances`) updated by trigger in the same transaction as the
     entries, with `CHECK` constraints: holder balances never negative, holds never above balance.
2. **The application role `aurelius_app` has no write grant on any ledger table.** It can SELECT and
   EXECUTE the `SECURITY DEFINER` functions `open_account`, `post_transaction`, `create_hold`,
   `release_hold`, `capture_hold`, `expire_holds`, `verify_balances`. The API pool always sets
   `role=aurelius_app`, even when the login user has more rights.
3. **Concurrency: deterministic row locking, not SERIALIZABLE.** Each posting locks the
   `account_balances` rows it touches with `SELECT … FOR UPDATE` in ascending account id, then checks
   availability (posted − held) on the locked rows, then writes — one transaction, no check-then-debit.
   Hold release/capture lock the hold row first, then balances in the same ascending order.
   - Why: predictable behaviour, no retry loop to get right in every caller, and the fixed order
     prevents deadlocks (tested with 40 opposite-direction transfers).
   - Cost: hot accounts (fee revenue, tax payable) serialize their writers. Acceptable at pilot scale;
     revisit with sub-accounts/sharded revenue accounts if load testing (DEC-18) shows contention.
4. **Idempotency at ledger level.** `reference` is unique per transaction and per hold. Same reference
   and same content hash → the original is returned (`replayed = true`); different content →
   `IDEMPOTENCY_CONFLICT`. An advisory lock on the reference serializes concurrent replays.
5. **Holds.** Available = posted − active holds. Capture consumes the hold and posts the debit in the
   same transaction, so the amount is never subtracted twice. Release and capture only act on an
   `ACTIVE` hold, so they are mutually exclusive. Partial capture is not supported yet.
6. **Access layer.** `pg` with hand-written SQL, no ORM, to keep locks and transactions explicit.
   Migrations are numbered `.sql` files applied by `services/api/src/database/migrate.ts`, which
   refuses to run if an applied file was changed.

## Tests

`tests/financial` runs against a real PostgreSQL: examples A–E, direct-SQL attacks on balance and
immutability, privilege checks for the app role, 20 parallel 8 000 XAF debits/holds on 10 000 XAF
(exactly one succeeds), release-vs-capture races, deadlock-free opposite transfers, idempotent
replays, and a projection rebuild check after every test.
