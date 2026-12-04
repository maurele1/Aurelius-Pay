-- Two dashboard indicators confirmed by Marc on 2026-12-04 (ADR-0025):
--   * duplicate requests absorbed: each repeat of a financial request with the same
--     Idempotency-Key, either answered with the stored response or refused while the first one
--     still runs. One row per repeat, with the route and the time only: never the person, the key
--     or the body.
--   * cash reduction per month: computed from existing tables, nothing to store.

CREATE TABLE app.idempotency_replays (
  id       bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  route    text        NOT NULL CHECK (length(route) BETWEEN 1 AND 128),
  outcome  text        NOT NULL CHECK (outcome IN ('REPLAYED', 'IN_PROGRESS')),
  at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idempotency_replays_at_idx ON app.idempotency_replays (at);
CREATE TRIGGER idempotency_replays_append_only BEFORE UPDATE OR DELETE ON app.idempotency_replays
  FOR EACH ROW EXECUTE FUNCTION ledger.trg_append_only();

REVOKE ALL ON app.idempotency_replays FROM PUBLIC;
GRANT SELECT, INSERT ON app.idempotency_replays TO aurelius_app;
