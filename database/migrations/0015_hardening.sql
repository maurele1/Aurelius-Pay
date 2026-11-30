-- Phase 9 (security review, docs/security-review.md):
--   1. The account holder is told of every sensitive change (spec ch. 6): a security notice is
--      queued in the outbox, in the same transaction as the audited action. It carries a code
--      only (no secret, no amount, no name), so a locked screen shows nothing sensitive.
--   2. Calls to the public endpoints are counted per client and per window, in PostgreSQL so that
--      every API instance shares the counts (spec ch. 16: "limitation des appels").
--   3. Old challenges, expired sign-up tokens and rate windows are purged by the worker.

-- ---------------------------------------------------------------------------------------------
-- 1. Security notices (finding H-1).
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION app.trg_security_notice() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  holder uuid;
  notice text;
BEGIN
  notice := CASE NEW.action
    WHEN 'RECOVERY_REQUESTED' THEN 'RECOVERY_REQUESTED'
    WHEN 'RECOVERY_APPROVED' THEN 'RECOVERY_APPROVED'
    WHEN 'RECOVERY_COMPLETED' THEN 'RECOVERY_COMPLETED'
    WHEN 'DEVICE_LINK_COMPLETED' THEN 'PASSKEY_ADDED'
    WHEN 'PASSKEY_REVOKED' THEN 'PASSKEY_REVOKED'
    WHEN 'PIN_CHANGED' THEN 'PIN_CHANGED'
    WHEN 'PIN_RESET_AFTER_RECOVERY' THEN 'PIN_RESET'
    WHEN 'PIN_LOCKED' THEN 'PIN_LOCKED'
    WHEN 'PIN_BLOCKED' THEN 'PIN_BLOCKED'
    WHEN 'BACKUP_CODES_GENERATED' THEN 'BACKUP_CODES_ISSUED'
    WHEN 'SESSION_REFRESH_REUSE' THEN 'SESSIONS_REVOKED'
    -- A passkey added from a signed-in session; the first one at sign-up is not a change.
    WHEN 'PASSKEY_REGISTERED' THEN
      CASE WHEN NEW.details->>'grant' = 'SESSION' THEN 'PASSKEY_ADDED' END
  END;
  IF notice IS NULL THEN
    RETURN NEW;
  END IF;
  -- The holder is the actor, except for a recovery asked by someone not signed in.
  holder := COALESCE((NEW.details->>'holder_user_id')::uuid, NEW.actor_user_id);
  IF holder IS NULL THEN
    RETURN NEW;
  END IF;
  INSERT INTO app.outbox_events (topic, aggregate_type, aggregate_id, dedupe_key, payload)
  VALUES ('security.notice', 'user', holder::text, 'audit:' || NEW.id,
          jsonb_build_object('user_id', holder::text, 'notice', notice,
                             'at', to_char(NEW.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))
  ON CONFLICT (topic, dedupe_key) DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE TRIGGER audit_events_security_notice AFTER INSERT ON app.audit_events
  FOR EACH ROW EXECUTE FUNCTION app.trg_security_notice();

-- ---------------------------------------------------------------------------------------------
-- 2. Rate windows for the public endpoints (finding H-2).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.rate_windows (
  bucket        text        NOT NULL CHECK (length(bucket) BETWEEN 3 AND 200),
  window_start  timestamptz NOT NULL,
  hits          integer     NOT NULL CHECK (hits > 0),
  PRIMARY KEY (bucket, window_start)
);

-- Counts one call and answers the new count for this window (atomic across instances).
CREATE FUNCTION app.rate_hit(p_bucket text, p_window_seconds integer) RETURNS integer
LANGUAGE sql AS $$
  INSERT INTO app.rate_windows (bucket, window_start, hits)
  VALUES (p_bucket,
          to_timestamp(floor(extract(epoch FROM now()) / p_window_seconds) * p_window_seconds),
          1)
  ON CONFLICT (bucket, window_start) DO UPDATE SET hits = app.rate_windows.hits + 1
  RETURNING hits;
$$;

-- ---------------------------------------------------------------------------------------------
-- 3. Purge of short-lived rows (finding M-4).
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION app.purge_expired() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE
  n integer;
  total integer := 0;
BEGIN
  DELETE FROM app.rate_windows WHERE window_start < now() - interval '1 day';
  GET DIAGNOSTICS n = ROW_COUNT; total := total + n;
  DELETE FROM app.webauthn_challenges WHERE expires_at < now() - interval '1 day';
  GET DIAGNOSTICS n = ROW_COUNT; total := total + n;
  RETURN total;
END;
$$;

REVOKE ALL ON app.rate_windows FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app.rate_hit(text, integer), app.purge_expired() FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON app.rate_windows TO aurelius_app;
GRANT EXECUTE ON FUNCTION app.rate_hit(text, integer), app.purge_expired() TO aurelius_app;
