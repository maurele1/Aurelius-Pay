-- Payment requests of the AP card (guide "Intégrer la carte AP" v1.1 p. 10, ADR-0019).
--   A person, or someone who sells for a business, asks one targeted payer (by AP code) for an
--   exact amount. Opening a request never debits: the payer pays it with the usual quote, order,
--   PIN and passkey, or declines it. A request is paid at most once (unique completed order, and
--   the request turns PAID only in the transaction of the ledger posting). The payer can block a
--   creator; requests are rate limited.

CREATE TABLE app.payment_requests (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Who asked: always a person with a session, checked by the API (never taken from the body).
  created_by_user_id  uuid        NOT NULL REFERENCES app.users (id),
  -- The account to credit: the creator's own, or a business where the creator sells.
  payee_account_id    uuid        NOT NULL REFERENCES app.payment_accounts (id),
  -- The targeted payer (a personal account).
  payer_account_id    uuid        NOT NULL REFERENCES app.payment_accounts (id),
  currency            char(3)     NOT NULL REFERENCES ledger.currencies (code),
  amount_minor        bigint      NOT NULL CHECK (amount_minor > 0),
  reason              text        CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 80),
  status              text        NOT NULL DEFAULT 'OPEN'
                                  CHECK (status IN ('OPEN', 'PAID', 'DECLINED', 'CANCELLED')),
  expires_at          timestamptz NOT NULL,
  paid_order_id       uuid        UNIQUE REFERENCES app.payment_orders (id),
  closed_at           timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (payee_account_id <> payer_account_id),
  CHECK (expires_at > created_at),
  CHECK ((status = 'PAID') = (paid_order_id IS NOT NULL)),
  CHECK ((status = 'OPEN') = (closed_at IS NULL))
);
CREATE INDEX payment_requests_payer_idx ON app.payment_requests (payer_account_id, created_at DESC);
CREATE INDEX payment_requests_creator_idx ON app.payment_requests (created_by_user_id, created_at DESC);
CREATE INDEX payment_requests_pair_open_idx ON app.payment_requests (created_by_user_id, payer_account_id)
  WHERE status = 'OPEN';

-- Only the status moves, once, from OPEN; nothing else ever changes, and nothing is deleted.
CREATE FUNCTION app.trg_payment_request_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: payment requests are never deleted' USING ERRCODE = 'AP019';
  END IF;
  IF (to_jsonb(NEW) - 'status' - 'paid_order_id' - 'closed_at' - 'updated_at')
     <> (to_jsonb(OLD) - 'status' - 'paid_order_id' - 'closed_at' - 'updated_at') THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: a payment request is immutable' USING ERRCODE = 'AP019';
  END IF;
  IF NEW.status <> OLD.status AND OLD.status <> 'OPEN' THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: request % -> %', OLD.status, NEW.status
      USING ERRCODE = 'AP019';
  END IF;
  -- A decline or a cancellation never erases a payment already engaged.
  IF NEW.status IN ('DECLINED', 'CANCELLED') AND EXISTS (
       SELECT 1 FROM app.payment_orders
        WHERE payment_request_id = NEW.id
          AND status IN ('AWAITING_REVIEW', 'AUTHORIZED', 'PROCESSING', 'COMPLETED')) THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: a payment of this request is engaged'
      USING ERRCODE = 'AP019';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER payment_requests_guard BEFORE UPDATE OR DELETE ON app.payment_requests
  FOR EACH ROW EXECUTE FUNCTION app.trg_payment_request_guard();

-- ---------------------------------------------------------------------------------------------
-- Paying a request: the payer's lookup names it, the quote and the order copy it.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.beneficiary_lookups ADD COLUMN payment_request_id uuid REFERENCES app.payment_requests (id);
ALTER TABLE app.beneficiary_lookups DROP CONSTRAINT beneficiary_lookups_source_check;
ALTER TABLE app.beneficiary_lookups ADD CONSTRAINT beneficiary_lookups_source_check
  CHECK (source IN ('ACCOUNT_NUMBER', 'MERCHANT_ACCOUNT', 'MERCHANT_LOCATION', 'INVOICE',
                    'GROUP_CONTRIBUTION', 'PAYMENT_REQUEST'));
ALTER TABLE app.beneficiary_lookups ADD CONSTRAINT beneficiary_lookups_request_source
  CHECK ((source = 'PAYMENT_REQUEST') = (payment_request_id IS NOT NULL));

ALTER TABLE app.payment_quotes ADD COLUMN payment_request_id uuid REFERENCES app.payment_requests (id);
ALTER TABLE app.payment_quotes ADD CONSTRAINT payment_quotes_request_target CHECK (
  payment_request_id IS NULL OR (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT')
                                 AND invoice_id IS NULL AND merchant_location_id IS NULL
                                 AND contribution_id IS NULL));

-- Immutable like the other parties of an order (the order guard compares every other column).
ALTER TABLE app.payment_orders ADD COLUMN payment_request_id uuid REFERENCES app.payment_requests (id);
-- The last line of defence: one completed order per request, whatever happens upstream.
CREATE UNIQUE INDEX payment_orders_request_paid_once_idx ON app.payment_orders (payment_request_id)
  WHERE status = 'COMPLETED' AND payment_request_id IS NOT NULL;

-- An order copies its quote's request, and only the targeted payer pays it, from that account,
-- to that payee, for that amount and currency.
CREATE FUNCTION app.trg_request_order_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_q uuid;
  v_ok boolean;
BEGIN
  SELECT payment_request_id INTO v_q FROM app.payment_quotes WHERE id = NEW.quote_id;
  IF v_q IS DISTINCT FROM NEW.payment_request_id THEN
    RAISE EXCEPTION 'REQUEST_INVALID: the order must copy its quote' USING ERRCODE = 'AP019';
  END IF;
  IF NEW.payment_request_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT r.payer_account_id = NEW.payer_account_id AND r.payee_account_id = NEW.payee_account_id
         AND r.amount_minor = NEW.principal_minor AND r.currency = NEW.currency
    INTO v_ok
    FROM app.payment_requests r WHERE r.id = NEW.payment_request_id;
  IF NOT coalesce(v_ok, false) THEN
    RAISE EXCEPTION 'REQUEST_INVALID: only the targeted payer pays this request, as asked'
      USING ERRCODE = 'AP019';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER payment_orders_request_check BEFORE INSERT ON app.payment_orders
  FOR EACH ROW EXECUTE FUNCTION app.trg_request_order_check();

-- When the order completes (in the transaction of the ledger posting), its request becomes PAID.
-- It must still be open, and the order created before the request expired; otherwise the whole
-- posting is rolled back.
CREATE FUNCTION app.trg_request_order_completed() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_r record;
BEGIN
  IF NEW.payment_request_id IS NULL OR NEW.status <> 'COMPLETED' OR OLD.status = 'COMPLETED' THEN
    RETURN NEW;
  END IF;
  SELECT id, status, expires_at INTO v_r
    FROM app.payment_requests WHERE id = NEW.payment_request_id FOR UPDATE;
  -- The API also refuses an expired request when the payer authorizes; an order held for a risk
  -- review was authorized in time and may complete after the request's expiry.
  IF v_r.status <> 'OPEN' OR v_r.expires_at <= NEW.created_at THEN
    RAISE EXCEPTION 'REQUEST_NOT_PAYABLE: the request is % or expired', v_r.status
      USING ERRCODE = 'AP019';
  END IF;
  UPDATE app.payment_requests
     SET status = 'PAID', paid_order_id = NEW.id, closed_at = now(), updated_at = now()
   WHERE id = v_r.id;
  RETURN NEW;
END
$$;
CREATE TRIGGER payment_orders_request_completed AFTER UPDATE OF status ON app.payment_orders
  FOR EACH ROW EXECUTE FUNCTION app.trg_request_order_completed();

-- ---------------------------------------------------------------------------------------------
-- Blocks and reports. A payer blocks a creator (person); a report is kept for operations.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.payment_request_blocks (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             uuid        NOT NULL REFERENCES app.users (id),
  blocked_user_id     uuid        NOT NULL REFERENCES app.users (id),
  reported            boolean     NOT NULL DEFAULT false,
  source_request_id   uuid        REFERENCES app.payment_requests (id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, blocked_user_id),
  CHECK (user_id <> blocked_user_id)
);

REVOKE ALL ON app.payment_requests, app.payment_request_blocks FROM PUBLIC;
REVOKE ALL ON FUNCTION app.trg_payment_request_guard(), app.trg_request_order_check(),
  app.trg_request_order_completed() FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON app.payment_requests TO aurelius_app;
GRANT SELECT, INSERT, UPDATE ON app.payment_request_blocks TO aurelius_app;

-- Open the channel in this simulation stage (ADR-0019). Production starts from what the
-- operator sets (runbook docs/runbooks/ap-card-flags.md).
UPDATE app.feature_flags SET enabled = true, note = 'Payment requests (PR 26)', updated_at = now()
 WHERE key = 'payment_requests_enabled';
