-- Account closure and data-rights requests (spec ch. 5, ch. 21, TC-G05; ADR-0016).
--   1. A customer asks to close their personal account. It must be empty, with nothing open. From
--      the request on, the wallet is frozen in the ledger: no movement in or out.
--   2. Support confirms (CLOSE) or refuses (REJECT, the account is active again). Only a CLOSE
--      decision lets the account become CLOSED; the number is never reused (0002) and every record
--      is kept (no DELETE grant anywhere).
--   3. Rectification and erasure requests are recorded and answered by compliance. An erasure never
--      removes what must be kept (retention matrix: docs/data-retention.md, DEC-17).

-- ---------------------------------------------------------------------------------------------
-- 1. Closure requests.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.account_closure_requests (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_account_id  uuid        NOT NULL REFERENCES app.payment_accounts (id),
  user_id             uuid        NOT NULL REFERENCES app.users (id),
  status              text        NOT NULL DEFAULT 'REQUESTED'
                                  CHECK (status IN ('REQUESTED', 'CANCELLED', 'CLOSED', 'REJECTED')),
  reason              text        CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 500),
  created_at          timestamptz NOT NULL DEFAULT now(),
  decided_at          timestamptz,
  CHECK ((status = 'REQUESTED') = (decided_at IS NULL))
);
CREATE UNIQUE INDEX account_closure_one_open ON app.account_closure_requests (payment_account_id)
  WHERE status = 'REQUESTED';

-- An account asked for closure (and then closed) must be empty: checked under the balance lock that
-- every posting and hold takes first, so no money can arrive or leave in between. The ledger wallet
-- follows: FROZEN while the request is open, CLOSED at the end, ACTIVE again if it is withdrawn.
CREATE FUNCTION app.trg_payment_account_closure() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, ledger, pg_temp AS $$
DECLARE
  v_bal ledger.account_balances%ROWTYPE;
BEGIN
  IF NEW.status IN ('CLOSURE_REQUESTED', 'CLOSED') THEN
    IF NEW.organization_id IS NOT NULL THEN
      RAISE EXCEPTION 'CLOSURE_REFUSED: business accounts are closed with their organization'
        USING ERRCODE = 'AP018';
    END IF;
    SELECT * INTO v_bal FROM ledger.account_balances WHERE account_id = NEW.ledger_account_id FOR UPDATE;
    IF v_bal.posted_minor <> 0 OR v_bal.held_minor <> 0 THEN
      RAISE EXCEPTION 'ACCOUNT_NOT_EMPTY: account % still holds funds', NEW.id USING ERRCODE = 'AP018';
    END IF;
  END IF;
  IF NEW.status = 'CLOSED' AND NOT EXISTS (
       SELECT 1 FROM app.account_closure_requests c
         JOIN app.ops_reviews r ON r.case_type = 'CLOSURE' AND r.case_id = c.id AND r.decision = 'CLOSE'
        WHERE c.payment_account_id = NEW.id AND c.status = 'REQUESTED') THEN
    RAISE EXCEPTION 'DECISION_REQUIRED: an account is closed only by a CLOSE decision'
      USING ERRCODE = 'AP018';
  END IF;
  UPDATE ledger.ledger_accounts
     SET status = CASE NEW.status WHEN 'CLOSURE_REQUESTED' THEN 'FROZEN'
                                  WHEN 'CLOSED' THEN 'CLOSED' ELSE 'ACTIVE' END
   WHERE id = NEW.ledger_account_id;
  RETURN NEW;
END
$$;
CREATE TRIGGER payment_accounts_closure BEFORE UPDATE OF status ON app.payment_accounts
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status
                     AND (NEW.status IN ('CLOSURE_REQUESTED', 'CLOSED') OR OLD.status = 'CLOSURE_REQUESTED'))
  EXECUTE FUNCTION app.trg_payment_account_closure();

-- ---------------------------------------------------------------------------------------------
-- 2. Data-rights requests (spec ch. 21: law 2024/017). The export is self-service; rectification
--    and erasure need a person.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.data_rights_requests (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  reference   text        NOT NULL UNIQUE CHECK (reference ~ '^DR-[0-9A-Z]{10}$'),
  user_id     uuid        NOT NULL REFERENCES app.users (id),
  kind        text        NOT NULL CHECK (kind IN ('RECTIFICATION', 'ERASURE')),
  details     text        NOT NULL CHECK (length(details) BETWEEN 3 AND 1000),
  status      text        NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ANSWERED', 'REJECTED')),
  answer      text        CHECK (answer IS NULL OR length(answer) BETWEEN 3 AND 500),
  created_at  timestamptz NOT NULL DEFAULT now(),
  decided_at  timestamptz,
  CHECK ((status = 'OPEN') = (decided_at IS NULL)),
  CHECK ((status = 'OPEN') = (answer IS NULL))
);
CREATE INDEX data_rights_requests_user_idx ON app.data_rights_requests (user_id, created_at);

-- ---------------------------------------------------------------------------------------------
-- 3. The two new queues: support decides closures, compliance answers data-rights requests.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.ops_reviews DROP CONSTRAINT ops_reviews_case_type_check;
ALTER TABLE app.ops_reviews ADD CONSTRAINT ops_reviews_case_type_check CHECK (case_type IN (
  'RISK_REVIEW', 'KYC', 'KYB', 'RECOVERY', 'DISPUTE', 'RECONCILIATION', 'CLOSURE', 'DATA_RIGHTS'));
ALTER TABLE app.ops_reviews DROP CONSTRAINT ops_reviews_check;
ALTER TABLE app.ops_reviews ADD CONSTRAINT ops_reviews_check CHECK (CASE case_type
  WHEN 'RISK_REVIEW' THEN decision IN ('CAPTURE', 'RELEASE')
  WHEN 'KYC' THEN decision IN ('APPROVE', 'REJECT')
  WHEN 'KYB' THEN decision IN ('APPROVE', 'REJECT')
  WHEN 'RECOVERY' THEN decision = 'REJECT'
  WHEN 'DISPUTE' THEN decision IN ('TAKE', 'NOTE', 'REJECT', 'CLOSE_NO_CREDIT')
  WHEN 'RECONCILIATION' THEN decision IN ('TAKE', 'NOTE')
  WHEN 'CLOSURE' THEN decision IN ('CLOSE', 'REJECT')
  WHEN 'DATA_RIGHTS' THEN decision IN ('ANSWER', 'REJECT')
END);

CREATE OR REPLACE FUNCTION app.ops_review_role(p_case_type text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_case_type
    WHEN 'RISK_REVIEW' THEN 'FRAUD'
    WHEN 'KYC' THEN 'COMPLIANCE'
    WHEN 'KYB' THEN 'COMPLIANCE'
    WHEN 'RECOVERY' THEN 'SUPPORT'
    WHEN 'DISPUTE' THEN 'SUPPORT'
    WHEN 'RECONCILIATION' THEN 'FINANCE'
    WHEN 'CLOSURE' THEN 'SUPPORT'
    WHEN 'DATA_RIGHTS' THEN 'COMPLIANCE'
  END
$$;

-- ---------------------------------------------------------------------------------------------
-- 4. The holder is told of a closure request, its withdrawal, the closure and a data export
--    (same notices as 0015: a code only).
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.trg_security_notice() RETURNS trigger LANGUAGE plpgsql AS $$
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
    WHEN 'ACCOUNT_CLOSURE_REQUESTED' THEN 'CLOSURE_REQUESTED'
    WHEN 'ACCOUNT_CLOSURE_CANCELLED' THEN 'CLOSURE_CANCELLED'
    WHEN 'ACCOUNT_CLOSED' THEN 'ACCOUNT_CLOSED'
    WHEN 'PERSONAL_DATA_EXPORTED' THEN 'DATA_EXPORTED'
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

REVOKE ALL ON app.account_closure_requests, app.data_rights_requests FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION app.trg_payment_account_closure() FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON app.account_closure_requests, app.data_rights_requests TO aurelius_app;
