-- Phase 5, part 3: refunds (spec ch. 7, 8, 13, 14, 17, 18; ADR-0007).
--   1. A new operation type REFUND, priced by explicit rules like the others (never zero by default).
--   2. Refund quotes and refund orders: a new order linked to the original payment, from the
--      organization that received it back to the account that paid it, never to another account.
--   3. The database refuses a refund beyond what remains refundable on the original payment, a
--      refund approved by the person who prepared it when a second person is required, and any
--      change of parties or amounts.
--   4. Single-use proofs: the approver's own PIN and the passkey of the approver's portal session.

-- ---------------------------------------------------------------------------------------------
-- 1. Operation type
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.fee_rules DROP CONSTRAINT fee_rules_operation_type_check;
ALTER TABLE app.fee_rules ADD CONSTRAINT fee_rules_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT', 'REFUND'));
ALTER TABLE app.tax_rules DROP CONSTRAINT tax_rules_operation_type_check;
ALTER TABLE app.tax_rules ADD CONSTRAINT tax_rules_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT', 'REFUND'));

-- ---------------------------------------------------------------------------------------------
-- 2. Refund quotes: what the preparer sees and agrees to, immutable.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.refund_quotes (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id         uuid        NOT NULL REFERENCES app.organizations (id),
  prepared_by             uuid        NOT NULL REFERENCES app.users (id),
  original_order_id       uuid        NOT NULL REFERENCES app.payment_orders (id),
  -- The organization's account (debited) and the original payer's account (credited).
  payer_account_id        uuid        NOT NULL REFERENCES app.payment_accounts (id),
  payee_account_id        uuid        NOT NULL REFERENCES app.payment_accounts (id),
  currency                char(3)     NOT NULL REFERENCES ledger.currencies (code),
  principal_minor         bigint      NOT NULL CHECK (principal_minor > 0),
  fee_minor               bigint      NOT NULL CHECK (fee_minor >= 0),
  tax_total_minor         bigint      NOT NULL CHECK (tax_total_minor >= 0),
  total_debit_minor       bigint      NOT NULL,
  recipient_credit_minor  bigint      NOT NULL,
  fee_rule_id             uuid        NOT NULL REFERENCES app.fee_rules (id),
  taxes                   jsonb       NOT NULL,
  placeholder_pricing     boolean     NOT NULL,
  requires_second_approver boolean    NOT NULL,
  reason                  text        NOT NULL CHECK (length(reason) BETWEEN 3 AND 200),
  quote_hash              text        NOT NULL CHECK (quote_hash ~ '^[0-9a-f]{64}$'),
  expires_at              timestamptz NOT NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  CHECK (payer_account_id <> payee_account_id),
  CHECK (total_debit_minor = principal_minor + fee_minor + tax_total_minor),
  CHECK (recipient_credit_minor = principal_minor),
  CHECK (jsonb_typeof(taxes) = 'array')
);
CREATE TRIGGER refund_quotes_append_only BEFORE UPDATE OR DELETE ON app.refund_quotes
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

-- The parties of a refund are the original payment's, swapped. Checked on every quote.
CREATE FUNCTION app.trg_refund_quote_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_order record;
BEGIN
  SELECT status, payer_account_id, payee_account_id, currency, principal_minor INTO v_order
    FROM app.payment_orders WHERE id = NEW.original_order_id;
  IF v_order.status <> 'COMPLETED' OR v_order.payer_account_id <> NEW.payee_account_id
     OR v_order.payee_account_id <> NEW.payer_account_id OR v_order.currency <> NEW.currency
     OR NEW.principal_minor > v_order.principal_minor THEN
    RAISE EXCEPTION 'REFUND_MISMATCH: a refund goes back to the original payer of a completed payment'
      USING ERRCODE = 'AP013';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM app.payment_accounts
                  WHERE id = NEW.payer_account_id AND organization_id = NEW.organization_id) THEN
    RAISE EXCEPTION 'REFUND_MISMATCH: the refund is paid by the organization that was paid'
      USING ERRCODE = 'AP013';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER refund_quotes_check BEFORE INSERT ON app.refund_quotes
  FOR EACH ROW EXECUTE FUNCTION app.trg_refund_quote_check();

-- ---------------------------------------------------------------------------------------------
-- 3. Refund orders (spec ch. 14: "le remboursement est un nouvel ordre lié à l'original"). The
--    original payment stays COMPLETED; its history is never rewritten.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.refund_orders (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  refund_quote_id         uuid        NOT NULL UNIQUE REFERENCES app.refund_quotes (id),
  organization_id         uuid        NOT NULL REFERENCES app.organizations (id),
  original_order_id       uuid        NOT NULL REFERENCES app.payment_orders (id),
  prepared_by             uuid        NOT NULL REFERENCES app.users (id),
  requires_second_approver boolean    NOT NULL,
  payer_account_id        uuid        NOT NULL REFERENCES app.payment_accounts (id),
  payee_account_id        uuid        NOT NULL REFERENCES app.payment_accounts (id),
  currency                char(3)     NOT NULL,
  principal_minor         bigint      NOT NULL CHECK (principal_minor > 0),
  fee_minor               bigint      NOT NULL CHECK (fee_minor >= 0),
  tax_total_minor         bigint      NOT NULL CHECK (tax_total_minor >= 0),
  total_debit_minor       bigint      NOT NULL,
  status                  text        NOT NULL CHECK (status IN (
                            'AWAITING_AUTHORIZATION', 'COMPLETED', 'FAILED', 'CANCELLED', 'EXPIRED')),
  status_reason           text        CHECK (status_reason IS NULL OR status_reason ~ '^[A-Z_]{3,64}$'),
  approved_by             uuid        REFERENCES app.users (id),
  journal_transaction_id  uuid        UNIQUE REFERENCES ledger.journal_transactions (id),
  expires_at              timestamptz NOT NULL,
  completed_at            timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CHECK (total_debit_minor = principal_minor + fee_minor + tax_total_minor),
  CHECK ((status = 'COMPLETED') = (journal_transaction_id IS NOT NULL)),
  CHECK ((status = 'COMPLETED') = (completed_at IS NOT NULL)),
  CHECK ((status = 'COMPLETED') = (approved_by IS NOT NULL)),
  -- Two-person rule (spec ch. 8, 16): above the threshold, the preparer never approves.
  CHECK (NOT requires_second_approver OR approved_by IS NULL OR approved_by <> prepared_by)
);
CREATE INDEX refund_orders_original_idx ON app.refund_orders (original_order_id);
CREATE INDEX refund_orders_org_idx ON app.refund_orders (organization_id, created_at DESC, id DESC);
CREATE INDEX refund_orders_payee_completed_idx
  ON app.refund_orders (payee_account_id, completed_at) WHERE status = 'COMPLETED';

CREATE FUNCTION app.trg_refund_order_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_q record;
  v_principal bigint;
  v_refunded bigint;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'AWAITING_AUTHORIZATION' OR NEW.approved_by IS NOT NULL THEN
      RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: refund orders start at AWAITING_AUTHORIZATION'
        USING ERRCODE = 'AP013';
    END IF;
    SELECT * INTO v_q FROM app.refund_quotes WHERE id = NEW.refund_quote_id;
    IF v_q.organization_id <> NEW.organization_id OR v_q.original_order_id <> NEW.original_order_id
       OR v_q.prepared_by <> NEW.prepared_by OR v_q.requires_second_approver <> NEW.requires_second_approver
       OR v_q.payer_account_id <> NEW.payer_account_id OR v_q.payee_account_id <> NEW.payee_account_id
       OR v_q.currency <> NEW.currency OR v_q.principal_minor <> NEW.principal_minor
       OR v_q.fee_minor <> NEW.fee_minor OR v_q.tax_total_minor <> NEW.tax_total_minor
       OR v_q.total_debit_minor <> NEW.total_debit_minor THEN
      RAISE EXCEPTION 'REFUND_MISMATCH: the order must copy its quote' USING ERRCODE = 'AP013';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - 'status' - 'status_reason' - 'approved_by' - 'journal_transaction_id'
        - 'completed_at' - 'updated_at')
     <> (to_jsonb(OLD) - 'status' - 'status_reason' - 'approved_by' - 'journal_transaction_id'
        - 'completed_at' - 'updated_at') THEN
    RAISE EXCEPTION 'ORDER_IMMUTABLE: parties and amounts never change' USING ERRCODE = 'AP013';
  END IF;
  IF OLD.status <> NEW.status AND OLD.status <> 'AWAITING_AUTHORIZATION' THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: % -> %', OLD.status, NEW.status USING ERRCODE = 'AP013';
  END IF;
  IF OLD.status <> 'AWAITING_AUTHORIZATION' AND (NEW.approved_by IS DISTINCT FROM OLD.approved_by
     OR NEW.journal_transaction_id IS DISTINCT FROM OLD.journal_transaction_id
     OR NEW.completed_at IS DISTINCT FROM OLD.completed_at) THEN
    RAISE EXCEPTION 'ORDER_IMMUTABLE: a final refund never changes' USING ERRCODE = 'AP013';
  END IF;
  IF NEW.status = 'COMPLETED' AND OLD.status <> 'COMPLETED' THEN
    -- Serialize refunds of one payment on its row, then cap their sum (TC-B08).
    SELECT principal_minor INTO v_principal FROM app.payment_orders
     WHERE id = NEW.original_order_id AND status = 'COMPLETED' FOR UPDATE;
    IF v_principal IS NULL THEN
      RAISE EXCEPTION 'REFUND_MISMATCH: the original payment is not completed' USING ERRCODE = 'AP013';
    END IF;
    SELECT coalesce(sum(principal_minor), 0) INTO v_refunded FROM app.refund_orders
     WHERE original_order_id = NEW.original_order_id AND status = 'COMPLETED' AND id <> NEW.id;
    IF v_refunded + NEW.principal_minor > v_principal THEN
      RAISE EXCEPTION 'REFUND_EXCEEDS_REFUNDABLE: % already refunded of %', v_refunded, v_principal
        USING ERRCODE = 'AP013';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER refund_orders_guard BEFORE INSERT OR UPDATE ON app.refund_orders
  FOR EACH ROW EXECUTE FUNCTION app.trg_refund_order_guard();

-- Every transition: actor, event, time, reference (spec ch. 14).
CREATE TABLE app.refund_order_events (
  id               bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  refund_order_id  uuid        NOT NULL REFERENCES app.refund_orders (id),
  from_status      text,
  to_status        text        NOT NULL,
  event            text        NOT NULL CHECK (event ~ '^[A-Z_]{3,64}$'),
  actor_user_id    uuid,
  correlation_id   text,
  reference        text,
  at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refund_order_events_order_idx ON app.refund_order_events (refund_order_id, id);
CREATE TRIGGER refund_order_events_append_only BEFORE UPDATE OR DELETE ON app.refund_order_events
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

-- ---------------------------------------------------------------------------------------------
-- 4. Single-use proofs: the approver's PIN, then the passkey of the approver's portal session
--    over a challenge bound to the refund order and its quote hash.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.refund_proofs (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  refund_order_id    uuid        NOT NULL REFERENCES app.refund_orders (id),
  user_id            uuid        NOT NULL REFERENCES app.users (id),
  session_id         uuid        NOT NULL REFERENCES app.sessions (id),
  credential_id      uuid        NOT NULL REFERENCES app.device_credentials (id),
  quote_hash         text        NOT NULL,
  pin_token_hash     text        NOT NULL UNIQUE,
  pin_version        integer     NOT NULL,
  challenge          text        NOT NULL UNIQUE,
  expires_at         timestamptz NOT NULL,
  consumed_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refund_proofs_order_idx ON app.refund_proofs (refund_order_id);

-- ---------------------------------------------------------------------------------------------
-- Privileges (no DELETE).
-- ---------------------------------------------------------------------------------------------
REVOKE ALL ON app.refund_quotes, app.refund_orders, app.refund_order_events, app.refund_proofs FROM PUBLIC;
REVOKE ALL ON FUNCTION app.trg_refund_quote_check(), app.trg_refund_order_guard() FROM PUBLIC;
GRANT SELECT, INSERT ON app.refund_quotes, app.refund_order_events TO aurelius_app;
GRANT SELECT, INSERT, UPDATE ON app.refund_orders, app.refund_proofs TO aurelius_app;
