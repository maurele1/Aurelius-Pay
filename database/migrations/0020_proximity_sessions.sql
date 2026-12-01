-- Proximity sessions of the AP card (guide "Intégrer la carte AP" v1.1 p. 11-12, ADR-0020).
--   Two people near each other link their apps through a short session: one opens it and shows an
--   opaque reference (a QR now, Bluetooth later), the other presents that reference under their own
--   session. The server pairs them, shows each the other's verified identity, and fixes one
--   direction (who pays, who receives). A session never debits and is not an authorization: the
--   payer still gets a quote and confirms with the PIN and passkey. One completed order per
--   session at most, and the session turns COMPLETED only in the transaction of the ledger posting.

CREATE TABLE app.proximity_sessions (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Only a hash of the reference is kept; the reference itself is shown once to the initiator.
  reference_hash          text        NOT NULL UNIQUE CHECK (reference_hash ~ '^[0-9a-f]{64}$'),
  channel                 text        NOT NULL CHECK (channel IN ('QR', 'BLE')),
  status                  text        NOT NULL DEFAULT 'WAITING'
                                      CHECK (status IN ('WAITING', 'PAIRED', 'READY', 'COMPLETED',
                                                        'CANCELLED')),
  -- Each participant: a person with a session, the account they act for, and their device.
  initiator_user_id       uuid        NOT NULL REFERENCES app.users (id),
  initiator_account_id    uuid        NOT NULL REFERENCES app.payment_accounts (id),
  initiator_credential_id uuid        NOT NULL REFERENCES app.device_credentials (id),
  joiner_user_id          uuid        REFERENCES app.users (id),
  joiner_account_id       uuid        REFERENCES app.payment_accounts (id),
  joiner_credential_id    uuid        REFERENCES app.device_credentials (id),
  initiator_role          text        CHECK (initiator_role IN ('PAY', 'RECEIVE')),
  joiner_role             text        CHECK (joiner_role IN ('PAY', 'RECEIVE')),
  -- Fixed once, when the two roles are complementary (status READY).
  payer_account_id        uuid        REFERENCES app.payment_accounts (id),
  payee_account_id        uuid        REFERENCES app.payment_accounts (id),
  currency                char(3)     NOT NULL REFERENCES ledger.currencies (code),
  -- Optional amount asked by the receiver; the payer's quote must then match it.
  amount_minor            bigint      CHECK (amount_minor > 0),
  expires_at              timestamptz NOT NULL,
  paid_order_id           uuid        UNIQUE REFERENCES app.payment_orders (id),
  closed_at               timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at),
  CHECK ((joiner_user_id IS NULL) = (joiner_account_id IS NULL)
         AND (joiner_user_id IS NULL) = (joiner_credential_id IS NULL)),
  CHECK (joiner_user_id IS DISTINCT FROM initiator_user_id),
  CHECK (joiner_account_id IS DISTINCT FROM initiator_account_id),
  CHECK ((status = 'WAITING') = (joiner_user_id IS NULL) OR status = 'CANCELLED'),
  CHECK (status <> 'WAITING' OR (initiator_role IS NULL AND joiner_role IS NULL)),
  -- One direction: READY and COMPLETED name a payer and a payee that match the two roles.
  CHECK ((payer_account_id IS NULL) = (payee_account_id IS NULL)),
  CHECK ((status IN ('READY', 'COMPLETED')) <= (payer_account_id IS NOT NULL)),
  CHECK (payer_account_id IS NULL OR (
           initiator_role IS NOT NULL AND joiner_role IS NOT NULL AND initiator_role <> joiner_role
           AND payer_account_id = CASE initiator_role WHEN 'PAY' THEN initiator_account_id
                                                      ELSE joiner_account_id END
           AND payee_account_id = CASE initiator_role WHEN 'RECEIVE' THEN initiator_account_id
                                                      ELSE joiner_account_id END)),
  CHECK ((status = 'COMPLETED') = (paid_order_id IS NOT NULL)),
  CHECK ((status IN ('COMPLETED', 'CANCELLED')) = (closed_at IS NOT NULL))
);
CREATE INDEX proximity_sessions_initiator_idx ON app.proximity_sessions (initiator_user_id, created_at DESC);
CREATE INDEX proximity_sessions_joiner_idx ON app.proximity_sessions (joiner_user_id, created_at DESC)
  WHERE joiner_user_id IS NOT NULL;

-- The allowed moves, each changing only its own columns; nothing is ever deleted.
CREATE FUNCTION app.trg_proximity_session_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_changed text[];
  v_allowed text[];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: proximity sessions are never deleted'
      USING ERRCODE = 'AP020';
  END IF;
  SELECT coalesce(array_agg(n.key), '{}') INTO v_changed
    FROM jsonb_each(to_jsonb(NEW)) n JOIN jsonb_each(to_jsonb(OLD)) o USING (key)
   WHERE n.value IS DISTINCT FROM o.value;

  v_allowed := CASE
    -- A second person joins.
    WHEN OLD.status = 'WAITING' AND NEW.status = 'PAIRED' AND OLD.joiner_user_id IS NULL THEN
      ARRAY['status', 'joiner_user_id', 'joiner_account_id', 'joiner_credential_id', 'expires_at',
            'updated_at']
    -- Each chooses Pay or Receive (the receiver may ask an amount) until one direction is set.
    WHEN OLD.status = 'PAIRED' AND NEW.status = 'PAIRED' THEN
      ARRAY['initiator_role', 'joiner_role', 'amount_minor', 'updated_at']
    WHEN OLD.status = 'PAIRED' AND NEW.status = 'READY' THEN
      ARRAY['status', 'initiator_role', 'joiner_role', 'amount_minor', 'payer_account_id',
            'payee_account_id', 'expires_at', 'updated_at']
    -- Only with the ledger posting of its order (trigger below).
    WHEN OLD.status = 'READY' AND NEW.status = 'COMPLETED' THEN
      ARRAY['status', 'paid_order_id', 'closed_at', 'updated_at']
    WHEN OLD.status IN ('WAITING', 'PAIRED', 'READY') AND NEW.status = 'CANCELLED' THEN
      ARRAY['status', 'closed_at', 'updated_at']
  END;
  IF v_allowed IS NULL OR NOT (v_changed <@ v_allowed) THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: proximity session % -> % (%)',
      OLD.status, NEW.status, array_to_string(v_changed, ',') USING ERRCODE = 'AP020';
  END IF;
  -- A cancellation never erases a payment already engaged.
  IF NEW.status = 'CANCELLED' AND EXISTS (
       SELECT 1 FROM app.payment_orders
        WHERE proximity_session_id = NEW.id
          AND status IN ('AWAITING_REVIEW', 'AUTHORIZED', 'PROCESSING', 'COMPLETED')) THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: a payment of this session is engaged'
      USING ERRCODE = 'AP020';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER proximity_sessions_guard BEFORE UPDATE OR DELETE ON app.proximity_sessions
  FOR EACH ROW EXECUTE FUNCTION app.trg_proximity_session_guard();

-- ---------------------------------------------------------------------------------------------
-- Paying through a session: the payer's lookup names it, the quote and the order copy it.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.beneficiary_lookups ADD COLUMN proximity_session_id uuid
  REFERENCES app.proximity_sessions (id);
ALTER TABLE app.beneficiary_lookups DROP CONSTRAINT beneficiary_lookups_source_check;
ALTER TABLE app.beneficiary_lookups ADD CONSTRAINT beneficiary_lookups_source_check
  CHECK (source IN ('ACCOUNT_NUMBER', 'MERCHANT_ACCOUNT', 'MERCHANT_LOCATION', 'INVOICE',
                    'GROUP_CONTRIBUTION', 'PAYMENT_REQUEST', 'PROXIMITY'));
ALTER TABLE app.beneficiary_lookups ADD CONSTRAINT beneficiary_lookups_proximity_source
  CHECK ((source = 'PROXIMITY') = (proximity_session_id IS NOT NULL));

ALTER TABLE app.payment_quotes ADD COLUMN proximity_session_id uuid
  REFERENCES app.proximity_sessions (id);
ALTER TABLE app.payment_quotes ADD CONSTRAINT payment_quotes_proximity_target CHECK (
  proximity_session_id IS NULL OR (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT')
                                   AND invoice_id IS NULL AND merchant_location_id IS NULL
                                   AND contribution_id IS NULL AND payment_request_id IS NULL));

-- Immutable like the other parties of an order (the order guard compares every other column).
ALTER TABLE app.payment_orders ADD COLUMN proximity_session_id uuid
  REFERENCES app.proximity_sessions (id);
-- The last line of defence: one completed order per session, whatever happens upstream.
CREATE UNIQUE INDEX payment_orders_proximity_paid_once_idx ON app.payment_orders (proximity_session_id)
  WHERE status = 'COMPLETED' AND proximity_session_id IS NOT NULL;

-- An order copies its quote's session; it is created while the session is READY and not expired,
-- by the payer the session names, to its payee, in its currency and at its amount when one was
-- asked.
CREATE FUNCTION app.trg_proximity_order_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_q uuid;
  v_ok boolean;
BEGIN
  SELECT proximity_session_id INTO v_q FROM app.payment_quotes WHERE id = NEW.quote_id;
  IF v_q IS DISTINCT FROM NEW.proximity_session_id THEN
    RAISE EXCEPTION 'SESSION_INVALID: the order must copy its quote' USING ERRCODE = 'AP020';
  END IF;
  IF NEW.proximity_session_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT s.status = 'READY' AND s.expires_at > now()
         AND s.payer_account_id = NEW.payer_account_id AND s.payee_account_id = NEW.payee_account_id
         AND s.currency = NEW.currency
         AND (s.amount_minor IS NULL OR s.amount_minor = NEW.principal_minor)
    INTO v_ok
    FROM app.proximity_sessions s WHERE s.id = NEW.proximity_session_id;
  IF NOT coalesce(v_ok, false) THEN
    RAISE EXCEPTION 'SESSION_INVALID: only the session''s payer pays, in its window, as agreed'
      USING ERRCODE = 'AP020';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER payment_orders_proximity_check BEFORE INSERT ON app.payment_orders
  FOR EACH ROW EXECUTE FUNCTION app.trg_proximity_order_check();

-- When the order completes (in the transaction of the ledger posting), its session becomes
-- COMPLETED. The session must still be READY, and the order created before it expired (the
-- session may expire while the payment is held for review); otherwise the posting is rolled back.
CREATE FUNCTION app.trg_proximity_order_completed() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_s record;
BEGIN
  IF NEW.proximity_session_id IS NULL OR NEW.status <> 'COMPLETED' OR OLD.status = 'COMPLETED' THEN
    RETURN NEW;
  END IF;
  SELECT id, status, expires_at INTO v_s
    FROM app.proximity_sessions WHERE id = NEW.proximity_session_id FOR UPDATE;
  IF v_s.status <> 'READY' OR v_s.expires_at <= NEW.created_at THEN
    RAISE EXCEPTION 'SESSION_NOT_PAYABLE: the session is % or expired', v_s.status
      USING ERRCODE = 'AP020';
  END IF;
  UPDATE app.proximity_sessions
     SET status = 'COMPLETED', paid_order_id = NEW.id, closed_at = now(), updated_at = now()
   WHERE id = v_s.id;
  RETURN NEW;
END
$$;
CREATE TRIGGER payment_orders_proximity_completed AFTER UPDATE OF status ON app.payment_orders
  FOR EACH ROW EXECUTE FUNCTION app.trg_proximity_order_completed();

-- ---------------------------------------------------------------------------------------------
-- Flag: proximity sessions through a QR rendezvous. Bluetooth keeps its own flag (closed).
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.feature_flags DROP CONSTRAINT feature_flags_key_check;
ALTER TABLE app.feature_flags ADD CONSTRAINT feature_flags_key_check CHECK (key IN (
  'quick_pay_enabled', 'payment_requests_enabled', 'qr_receive_enabled',
  'proximity_sessions_enabled', 'proximity_ble_enabled', 'nfc_enabled'));
-- Open in this simulation stage (ADR-0020). Production starts from what the operator sets
-- (runbook docs/runbooks/ap-card-flags.md).
INSERT INTO app.feature_flags (key, enabled, note) VALUES
  ('proximity_sessions_enabled', true, 'Proximity sessions by QR rendezvous (PR 27)');

REVOKE ALL ON app.proximity_sessions FROM PUBLIC;
REVOKE ALL ON FUNCTION app.trg_proximity_session_guard(), app.trg_proximity_order_check(),
  app.trg_proximity_order_completed() FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON app.proximity_sessions TO aurelius_app;
