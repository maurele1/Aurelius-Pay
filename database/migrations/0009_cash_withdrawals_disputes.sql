-- Phase 6, part 2: cash withdrawals, uncertain delivery and disputes (spec ch. 11, 15, 17, 18, 23;
-- ADR-0009).
--   1. A withdrawal is quoted to the customer for one agent point, authorized with the customer's
--      PIN and passkey, and its total is RESERVED (a ledger hold without deadline). The customer gets
--      a single-use withdrawal code bound to that point, that amount and a short validity; only its
--      hash is stored.
--   2. The operator accepts it with the code at its own open till, starts the delivery, then declares
--      the cash handed over; only then is the hold captured: the customer is debited and the agent
--      float credited once (spec ch. 15, example C), the commission on its own transaction.
--   3. Before acceptance, expiry or cancellation releases the reservation. Once the delivery started,
--      nothing ever releases it automatically: a delivery left in progress becomes DISPUTED and a
--      case is opened; the funds stay reserved until the case is decided (Phase 8).
--   4. Disputes: a customer case is independent of the agent (TC-C05); evidence is append-only.

-- ---------------------------------------------------------------------------------------------
-- 1. Pricing and commissions know the withdrawal
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.fee_rules DROP CONSTRAINT fee_rules_operation_type_check;
ALTER TABLE app.fee_rules ADD CONSTRAINT fee_rules_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT', 'REFUND',
                            'CASH_DEPOSIT', 'CASH_WITHDRAWAL'));
ALTER TABLE app.tax_rules DROP CONSTRAINT tax_rules_operation_type_check;
ALTER TABLE app.tax_rules ADD CONSTRAINT tax_rules_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT', 'REFUND',
                            'CASH_DEPOSIT', 'CASH_WITHDRAWAL'));
ALTER TABLE app.agent_commission_rules DROP CONSTRAINT agent_commission_rules_operation_type_check;
ALTER TABLE app.agent_commission_rules ADD CONSTRAINT agent_commission_rules_operation_type_check
  CHECK (operation_type IN ('CASH_DEPOSIT', 'CASH_WITHDRAWAL'));

-- ---------------------------------------------------------------------------------------------
-- 2. Withdrawal quotes: made for the customer, at one agent point (append-only)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.cash_withdrawal_quotes (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 uuid        NOT NULL REFERENCES app.users (id),
  customer_account_id     uuid        NOT NULL REFERENCES app.payment_accounts (id),
  organization_id         uuid        NOT NULL REFERENCES app.agent_profiles (organization_id),
  location_id             uuid        NOT NULL REFERENCES app.agent_points (location_id),
  float_ledger_account_id uuid        NOT NULL REFERENCES ledger.ledger_accounts (id),
  currency                char(3)     NOT NULL REFERENCES ledger.currencies (code),
  -- Cash the customer receives; the customer's account is debited by the total.
  principal_minor         bigint      NOT NULL CHECK (principal_minor > 0),
  fee_minor               bigint      NOT NULL CHECK (fee_minor >= 0),
  tax_total_minor         bigint      NOT NULL CHECK (tax_total_minor >= 0),
  total_debit_minor       bigint      NOT NULL,
  cash_out_minor          bigint      NOT NULL,
  fee_rule_id             uuid        NOT NULL REFERENCES app.fee_rules (id),
  taxes                   jsonb       NOT NULL,
  commission_rule_id      uuid        NOT NULL REFERENCES app.agent_commission_rules (id),
  commission_minor        bigint      NOT NULL CHECK (commission_minor >= 0),
  placeholder_pricing     boolean     NOT NULL,
  quote_hash              text        NOT NULL CHECK (quote_hash ~ '^[0-9a-f]{64}$'),
  expires_at              timestamptz NOT NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  CHECK (total_debit_minor = principal_minor + fee_minor + tax_total_minor),
  CHECK (cash_out_minor = principal_minor),
  CHECK (jsonb_typeof(taxes) = 'array')
);
CREATE INDEX cash_withdrawal_quotes_user_idx ON app.cash_withdrawal_quotes (user_id, created_at);
CREATE TRIGGER cash_withdrawal_quotes_append_only BEFORE UPDATE OR DELETE ON app.cash_withdrawal_quotes
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

CREATE FUNCTION app.trg_cash_withdrawal_quote_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app.payment_accounts
                  WHERE id = NEW.customer_account_id AND user_id = NEW.user_id
                    AND currency = NEW.currency) THEN
    RAISE EXCEPTION 'CASH_MISMATCH: a withdrawal debits the customer''s own account'
      USING ERRCODE = 'AP014';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM app.agent_points pt
                   JOIN app.agent_profiles p ON p.organization_id = pt.organization_id
                  WHERE pt.location_id = NEW.location_id AND pt.organization_id = NEW.organization_id
                    AND p.float_ledger_account_id = NEW.float_ledger_account_id) THEN
    RAISE EXCEPTION 'CASH_MISMATCH: a withdrawal is quoted at a point of its agent'
      USING ERRCODE = 'AP014';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER cash_withdrawal_quotes_check BEFORE INSERT ON app.cash_withdrawal_quotes
  FOR EACH ROW EXECUTE FUNCTION app.trg_cash_withdrawal_quote_check();

-- ---------------------------------------------------------------------------------------------
-- 3. Cash operations hold withdrawals too
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.cash_operations
  DROP CONSTRAINT cash_operations_kind_check,
  DROP CONSTRAINT cash_operations_check,
  DROP CONSTRAINT cash_operations_receipt_number_check,
  ALTER COLUMN deposit_quote_id DROP NOT NULL,
  ALTER COLUMN till_id DROP NOT NULL,
  ALTER COLUMN operator_user_id DROP NOT NULL,
  ADD COLUMN withdrawal_quote_id   uuid        UNIQUE REFERENCES app.cash_withdrawal_quotes (id),
  ADD COLUMN total_debit_minor     bigint,
  ADD COLUMN cash_out_minor        bigint      NOT NULL DEFAULT 0,
  ADD COLUMN hold_id               uuid        UNIQUE REFERENCES ledger.funds_holds (id),
  -- sha256 of the withdrawal code; the code itself is shown once to the customer, never stored.
  ADD COLUMN code_hash             text        UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN code_expires_at       timestamptz,
  ADD COLUMN code_attempts         integer     NOT NULL DEFAULT 0 CHECK (code_attempts BETWEEN 0 AND 5),
  ADD COLUMN status_reason         text        CHECK (status_reason ~ '^[A-Z_]{3,40}$'),
  ADD COLUMN accepted_at           timestamptz,
  ADD COLUMN delivery_started_at   timestamptz,
  ADD COLUMN delivery_declared_at  timestamptz,
  ADD COLUMN updated_at            timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT cash_operations_kind_check CHECK (kind IN ('DEPOSIT', 'WITHDRAWAL')),
  ADD CONSTRAINT cash_operations_receipt_number_check
    CHECK (receipt_number ~ '^(DP|WD)-[0-9A-Z]{10}$'),
  ADD CONSTRAINT cash_operations_deposit_shape CHECK (kind <> 'DEPOSIT' OR (
    deposit_quote_id IS NOT NULL AND withdrawal_quote_id IS NULL AND till_id IS NOT NULL
    AND operator_user_id IS NOT NULL AND receipt_number LIKE 'DP-%'
    AND cash_in_minor = principal_minor + fee_minor + tax_total_minor AND cash_out_minor = 0
    AND hold_id IS NULL AND code_hash IS NULL)),
  ADD CONSTRAINT cash_operations_withdrawal_shape CHECK (kind <> 'WITHDRAWAL' OR (
    withdrawal_quote_id IS NOT NULL AND deposit_quote_id IS NULL AND receipt_number LIKE 'WD-%'
    AND total_debit_minor = principal_minor + fee_minor + tax_total_minor
    AND cash_in_minor = 0 AND cash_out_minor = principal_minor
    AND hold_id IS NOT NULL AND code_hash IS NOT NULL AND code_expires_at IS NOT NULL
    AND status IN ('FUNDS_RESERVED', 'ACCEPTED', 'DELIVERY_IN_PROGRESS', 'DELIVERY_DECLARED',
                   'COMPLETED', 'DISPUTED', 'EXPIRED', 'CANCELLED'))),
  -- The till and its operator are set together, when the operator accepts.
  ADD CONSTRAINT cash_operations_accepted_shape CHECK (
    (till_id IS NULL) = (operator_user_id IS NULL)
    AND (kind = 'DEPOSIT' OR (till_id IS NULL) = (accepted_at IS NULL))),
  ADD CONSTRAINT cash_operations_delivery_shape CHECK (kind = 'DEPOSIT' OR (
    (status NOT IN ('ACCEPTED', 'DELIVERY_IN_PROGRESS', 'DELIVERY_DECLARED', 'COMPLETED')
       OR accepted_at IS NOT NULL)
    AND (status NOT IN ('DELIVERY_IN_PROGRESS', 'DELIVERY_DECLARED', 'COMPLETED')
       OR delivery_started_at IS NOT NULL)
    AND (status NOT IN ('DELIVERY_DECLARED', 'COMPLETED') OR delivery_declared_at IS NOT NULL)));
CREATE INDEX cash_operations_pending_idx ON app.cash_operations (location_id, code_expires_at)
  WHERE kind = 'WITHDRAWAL' AND status = 'FUNDS_RESERVED';
CREATE INDEX cash_operations_delivery_idx ON app.cash_operations (delivery_started_at)
  WHERE kind = 'WITHDRAWAL' AND status = 'DELIVERY_IN_PROGRESS';

-- Withdrawal transitions (spec ch. 11). EXPIRED and CANCELLED only before the delivery started:
-- a delivery in progress or declared never returns the money by itself.
CREATE FUNCTION app.cash_withdrawal_transition_ok(p_from text, p_to text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT (p_from, p_to) IN (
    ('FUNDS_RESERVED', 'ACCEPTED'), ('FUNDS_RESERVED', 'EXPIRED'), ('FUNDS_RESERVED', 'CANCELLED'),
    ('ACCEPTED', 'DELIVERY_IN_PROGRESS'), ('ACCEPTED', 'CANCELLED'),
    ('DELIVERY_IN_PROGRESS', 'DELIVERY_DECLARED'), ('DELIVERY_IN_PROGRESS', 'DISPUTED'),
    ('DELIVERY_DECLARED', 'COMPLETED'), ('DELIVERY_DECLARED', 'DISPUTED'))
$$;

CREATE OR REPLACE FUNCTION app.trg_cash_operation_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_q record;
  v_hold record;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.kind = 'DEPOSIT' THEN
    RAISE EXCEPTION 'OPERATION_IMMUTABLE: a completed deposit never changes' USING ERRCODE = 'AP014';
  END IF;

  IF TG_OP = 'INSERT' AND NEW.kind = 'DEPOSIT' THEN
    SELECT * INTO v_q FROM app.cash_deposit_quotes WHERE id = NEW.deposit_quote_id;
    IF v_q.organization_id <> NEW.organization_id OR v_q.location_id <> NEW.location_id
       OR v_q.till_id <> NEW.till_id OR v_q.operator_user_id <> NEW.operator_user_id
       OR v_q.customer_account_id <> NEW.customer_account_id OR v_q.currency <> NEW.currency
       OR v_q.principal_minor <> NEW.principal_minor OR v_q.fee_minor <> NEW.fee_minor
       OR v_q.tax_total_minor <> NEW.tax_total_minor OR v_q.cash_in_minor <> NEW.cash_in_minor
       OR v_q.commission_minor <> NEW.commission_minor THEN
      RAISE EXCEPTION 'CASH_MISMATCH: the operation must copy its quote' USING ERRCODE = 'AP014';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM app.agent_tills t
                     JOIN app.agent_points pt ON pt.location_id = t.location_id
                     JOIN app.agent_profiles p ON p.organization_id = t.organization_id
                    WHERE t.id = NEW.till_id AND t.status = 'OPEN'
                      AND pt.status = 'ACTIVE' AND p.status = 'ACTIVE') THEN
      RAISE EXCEPTION 'AGENT_UNAVAILABLE: the till, point or agent is not active' USING ERRCODE = 'AP014';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- A withdrawal starts reserved, copies its quote, and its hold reserves exactly its total on
    -- the customer's account.
    SELECT * INTO v_q FROM app.cash_withdrawal_quotes WHERE id = NEW.withdrawal_quote_id;
    IF v_q.organization_id <> NEW.organization_id OR v_q.location_id <> NEW.location_id
       OR v_q.customer_account_id <> NEW.customer_account_id OR v_q.currency <> NEW.currency
       OR v_q.principal_minor <> NEW.principal_minor OR v_q.fee_minor <> NEW.fee_minor
       OR v_q.tax_total_minor <> NEW.tax_total_minor OR v_q.total_debit_minor <> NEW.total_debit_minor
       OR v_q.commission_minor <> NEW.commission_minor THEN
      RAISE EXCEPTION 'CASH_MISMATCH: the operation must copy its quote' USING ERRCODE = 'AP014';
    END IF;
    IF NEW.status <> 'FUNDS_RESERVED' OR NEW.till_id IS NOT NULL OR NEW.code_attempts <> 0
       OR NEW.journal_transaction_id IS NOT NULL OR NEW.commission_transaction_id IS NOT NULL THEN
      RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: a withdrawal starts with its funds reserved'
        USING ERRCODE = 'AP014';
    END IF;
    SELECT h.* INTO v_hold FROM ledger.funds_holds h
      JOIN app.payment_accounts pa ON pa.ledger_account_id = h.account_id
     WHERE h.id = NEW.hold_id AND pa.id = NEW.customer_account_id;
    IF NOT FOUND OR v_hold.status <> 'ACTIVE' OR v_hold.amount_minor <> NEW.total_debit_minor THEN
      RAISE EXCEPTION 'CASH_MISMATCH: the hold must reserve the total on the customer''s account'
        USING ERRCODE = 'AP014';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM app.agent_points pt
                     JOIN app.agent_profiles p ON p.organization_id = pt.organization_id
                    WHERE pt.location_id = NEW.location_id AND pt.status = 'ACTIVE'
                      AND p.status = 'ACTIVE') THEN
      RAISE EXCEPTION 'AGENT_UNAVAILABLE: the point or agent is not active' USING ERRCODE = 'AP014';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE of a withdrawal: only its progress changes, along the allowed transitions.
  IF (to_jsonb(NEW) - 'status' - 'status_reason' - 'till_id' - 'operator_user_id' - 'accepted_at'
        - 'delivery_started_at' - 'delivery_declared_at' - 'journal_transaction_id'
        - 'commission_transaction_id' - 'completed_at' - 'code_attempts' - 'updated_at')
     <> (to_jsonb(OLD) - 'status' - 'status_reason' - 'till_id' - 'operator_user_id' - 'accepted_at'
        - 'delivery_started_at' - 'delivery_declared_at' - 'journal_transaction_id'
        - 'commission_transaction_id' - 'completed_at' - 'code_attempts' - 'updated_at') THEN
    RAISE EXCEPTION 'OPERATION_IMMUTABLE: a withdrawal keeps its quote, code and hold'
      USING ERRCODE = 'AP014';
  END IF;
  IF (OLD.till_id IS NOT NULL AND NEW.till_id IS DISTINCT FROM OLD.till_id)
     OR (OLD.operator_user_id IS NOT NULL AND NEW.operator_user_id IS DISTINCT FROM OLD.operator_user_id)
     OR (OLD.accepted_at IS NOT NULL AND NEW.accepted_at IS DISTINCT FROM OLD.accepted_at)
     OR (OLD.delivery_started_at IS NOT NULL AND NEW.delivery_started_at IS DISTINCT FROM OLD.delivery_started_at)
     OR (OLD.delivery_declared_at IS NOT NULL AND NEW.delivery_declared_at IS DISTINCT FROM OLD.delivery_declared_at)
     OR NEW.code_attempts < OLD.code_attempts THEN
    RAISE EXCEPTION 'OPERATION_IMMUTABLE: what happened to a withdrawal is never rewritten'
      USING ERRCODE = 'AP014';
  END IF;
  IF NEW.status = OLD.status THEN
    IF NEW.status <> 'FUNDS_RESERVED' OR to_jsonb(NEW) - 'code_attempts' - 'updated_at'
                                         <> to_jsonb(OLD) - 'code_attempts' - 'updated_at' THEN
      RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: % stays %', OLD.id, OLD.status
        USING ERRCODE = 'AP014';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT app.cash_withdrawal_transition_ok(OLD.status, NEW.status) THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: % to %', OLD.status, NEW.status USING ERRCODE = 'AP014';
  END IF;
  SELECT * INTO v_hold FROM ledger.funds_holds WHERE id = NEW.hold_id;
  IF NEW.status = 'ACCEPTED' AND NOT EXISTS (
       SELECT 1 FROM app.agent_tills t
         JOIN app.agent_points pt ON pt.location_id = t.location_id
         JOIN app.agent_profiles p ON p.organization_id = t.organization_id
        WHERE t.id = NEW.till_id AND t.status = 'OPEN' AND t.operator_user_id = NEW.operator_user_id
          AND t.location_id = NEW.location_id AND t.currency = NEW.currency
          AND pt.status = 'ACTIVE' AND p.status = 'ACTIVE') THEN
    RAISE EXCEPTION 'AGENT_UNAVAILABLE: accepted at an open till of this point' USING ERRCODE = 'AP014';
  END IF;
  IF NEW.status = 'ACCEPTED' AND (OLD.code_expires_at <= now() OR v_hold.status <> 'ACTIVE') THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: the withdrawal code has expired' USING ERRCODE = 'AP014';
  END IF;
  IF NEW.status IN ('EXPIRED', 'CANCELLED') AND v_hold.status <> 'RELEASED' THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: the reservation is released first' USING ERRCODE = 'AP014';
  END IF;
  IF NEW.status = 'COMPLETED' AND (v_hold.status <> 'CAPTURED'
       OR v_hold.capture_transaction_id IS DISTINCT FROM NEW.journal_transaction_id) THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: a withdrawal completes by capturing its hold'
      USING ERRCODE = 'AP014';
  END IF;
  IF NEW.status = 'DISPUTED' AND v_hold.status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: a disputed withdrawal keeps its reservation'
      USING ERRCODE = 'AP014';
  END IF;
  RETURN NEW;
END
$$;

-- What happened to each withdrawal, step by step (append-only).
CREATE TABLE app.cash_operation_events (
  id             bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  operation_id   uuid        NOT NULL REFERENCES app.cash_operations (id),
  from_status    text,
  to_status      text        NOT NULL,
  reason         text        NOT NULL CHECK (reason ~ '^[A-Z_]{3,40}$'),
  actor_user_id  uuid        REFERENCES app.users (id),
  at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cash_operation_events_op_idx ON app.cash_operation_events (operation_id, id);
CREATE TRIGGER cash_operation_events_append_only BEFORE UPDATE OR DELETE ON app.cash_operation_events
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

-- Every code entered by an operator, right or wrong: limits per operation and per operator.
CREATE TABLE app.withdrawal_code_attempts (
  id                bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  operation_id      uuid        NOT NULL REFERENCES app.cash_operations (id),
  operator_user_id  uuid        NOT NULL REFERENCES app.users (id),
  succeeded         boolean     NOT NULL,
  at                timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX withdrawal_code_attempts_operator_idx
  ON app.withdrawal_code_attempts (operator_user_id, at) WHERE NOT succeeded;
CREATE TRIGGER withdrawal_code_attempts_append_only BEFORE UPDATE OR DELETE ON app.withdrawal_code_attempts
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

-- Customer proofs for a withdrawal: the same single-use table as the operator's deposit proofs.
ALTER TABLE app.cash_proofs
  ALTER COLUMN deposit_quote_id DROP NOT NULL,
  ADD COLUMN withdrawal_quote_id uuid REFERENCES app.cash_withdrawal_quotes (id),
  ADD CONSTRAINT cash_proofs_one_quote CHECK (num_nonnulls(deposit_quote_id, withdrawal_quote_id) = 1);
CREATE INDEX cash_proofs_withdrawal_quote_idx ON app.cash_proofs (withdrawal_quote_id);

-- ---------------------------------------------------------------------------------------------
-- 4. Disputes (spec ch. 17 Dispute, ch. 23). Resolution by operations comes with Phase 8; here a
--    case is opened, kept and completed with evidence. Nothing is ever deleted.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.disputes (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  reference          text        NOT NULL UNIQUE CHECK (reference ~ '^DS-[0-9A-Z]{10}$'),
  category           text        NOT NULL CHECK (category IN (
                       'DEPOSIT_NOT_CREDITED', 'CASH_NOT_RECEIVED', 'INCORRECT_AMOUNT',
                       'CASH_DELIVERY_UNCERTAIN')),
  status             text        NOT NULL DEFAULT 'OPEN'
                                 CHECK (status IN ('OPEN', 'UNDER_REVIEW', 'RESOLVED', 'REJECTED')),
  opened_via         text        NOT NULL CHECK (opened_via IN ('CUSTOMER', 'AGENT', 'SYSTEM')),
  opened_by_user_id  uuid        REFERENCES app.users (id),
  -- The customer whose money the case is about.
  customer_user_id   uuid        NOT NULL REFERENCES app.users (id),
  cash_operation_id  uuid        REFERENCES app.cash_operations (id),
  agent_point_id     uuid        REFERENCES app.agent_points (location_id),
  occurred_at        timestamptz,
  currency           char(3)     REFERENCES ledger.currencies (code),
  amount_minor       bigint      CHECK (amount_minor > 0),
  receipt_reference  text        CHECK (receipt_reference ~ '^[A-Z0-9-]{3,40}$'),
  description        text        NOT NULL CHECK (length(description) BETWEEN 3 AND 1000),
  -- A customer's case is handled by operations, never by the agent concerned (spec ch. 11).
  assigned_team      text        NOT NULL DEFAULT 'OPERATIONS' CHECK (assigned_team = 'OPERATIONS'),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((opened_via = 'SYSTEM') = (opened_by_user_id IS NULL)),
  CHECK (opened_via <> 'CUSTOMER' OR opened_by_user_id = customer_user_id),
  CHECK ((amount_minor IS NULL) = (currency IS NULL)),
  -- A deposit that was not credited may have no operation: the point, the time and the amount.
  CHECK (category <> 'DEPOSIT_NOT_CREDITED'
         OR (agent_point_id IS NOT NULL AND occurred_at IS NOT NULL AND amount_minor IS NOT NULL)),
  CHECK (category NOT IN ('CASH_NOT_RECEIVED', 'CASH_DELIVERY_UNCERTAIN', 'INCORRECT_AMOUNT')
         OR cash_operation_id IS NOT NULL)
);
CREATE INDEX disputes_customer_idx ON app.disputes (customer_user_id, created_at DESC);
-- One open case per operation.
CREATE UNIQUE INDEX disputes_one_open_per_operation ON app.disputes (cash_operation_id)
  WHERE cash_operation_id IS NOT NULL AND status IN ('OPEN', 'UNDER_REVIEW');

CREATE FUNCTION app.trg_dispute_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_op record;
BEGIN
  IF NEW.cash_operation_id IS NOT NULL THEN
    SELECT c.*, pa.user_id AS customer_user_id INTO v_op
      FROM app.cash_operations c JOIN app.payment_accounts pa ON pa.id = c.customer_account_id
     WHERE c.id = NEW.cash_operation_id;
    IF v_op.customer_user_id <> NEW.customer_user_id
       OR (NEW.agent_point_id IS NOT NULL AND NEW.agent_point_id <> v_op.location_id) THEN
      RAISE EXCEPTION 'CASH_MISMATCH: a case is about the customer''s own operation'
        USING ERRCODE = 'AP014';
    END IF;
    -- An agent only reports a delivery it has itself started.
    IF NEW.opened_via = 'AGENT' AND (NEW.category <> 'CASH_DELIVERY_UNCERTAIN'
                                     OR v_op.operator_user_id IS DISTINCT FROM NEW.opened_by_user_id) THEN
      RAISE EXCEPTION 'CASH_MISMATCH: an operator reports its own delivery only' USING ERRCODE = 'AP014';
    END IF;
  ELSIF NEW.opened_via <> 'CUSTOMER' THEN
    RAISE EXCEPTION 'CASH_MISMATCH: an agent or system case is about an operation' USING ERRCODE = 'AP014';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER disputes_check BEFORE INSERT ON app.disputes
  FOR EACH ROW EXECUTE FUNCTION app.trg_dispute_check();
-- Resolution (Phase 8) changes the status only.
CREATE FUNCTION app.trg_dispute_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' OR (to_jsonb(NEW) - 'status' - 'updated_at') <> (to_jsonb(OLD) - 'status' - 'updated_at') THEN
    RAISE EXCEPTION 'DISPUTE_IMMUTABLE: a case is never rewritten' USING ERRCODE = 'AP014';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER disputes_guard BEFORE UPDATE OR DELETE ON app.disputes
  FOR EACH ROW EXECUTE FUNCTION app.trg_dispute_guard();

CREATE TABLE app.dispute_evidence (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  dispute_id       uuid        NOT NULL REFERENCES app.disputes (id),
  added_by_user_id uuid        REFERENCES app.users (id),
  kind             text        NOT NULL CHECK (kind IN ('NOTE', 'REFERENCE')),
  content          text        NOT NULL CHECK (length(content) BETWEEN 1 AND 1000),
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dispute_evidence_dispute_idx ON app.dispute_evidence (dispute_id, created_at);
CREATE TRIGGER dispute_evidence_append_only BEFORE UPDATE OR DELETE ON app.dispute_evidence
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

-- ---------------------------------------------------------------------------------------------
-- 5. Time-outs, run by the worker (and by the API for one customer before reading)
-- ---------------------------------------------------------------------------------------------
-- A withdrawal not accepted before its code expires: the reservation is released.
CREATE FUNCTION app.expire_cash_withdrawals(p_user_id uuid DEFAULT NULL) RETURNS integer
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_op record;
  v_count integer := 0;
BEGIN
  FOR v_op IN
    SELECT c.id, c.hold_id, pa.user_id
      FROM app.cash_operations c JOIN app.payment_accounts pa ON pa.id = c.customer_account_id
     WHERE c.kind = 'WITHDRAWAL' AND c.status = 'FUNDS_RESERVED' AND c.code_expires_at <= now()
       AND (p_user_id IS NULL OR pa.user_id = p_user_id)
     ORDER BY c.id
       FOR UPDATE OF c SKIP LOCKED
  LOOP
    PERFORM ledger.release_hold(v_op.hold_id);
    UPDATE app.cash_operations
       SET status = 'EXPIRED', status_reason = 'CODE_EXPIRED', updated_at = now()
     WHERE id = v_op.id;
    INSERT INTO app.cash_operation_events (operation_id, from_status, to_status, reason)
    VALUES (v_op.id, 'FUNDS_RESERVED', 'EXPIRED', 'CODE_EXPIRED');
    INSERT INTO app.outbox_events (topic, aggregate_type, aggregate_id, dedupe_key, payload)
    VALUES ('cash_withdrawal.expired', 'cash_operation', v_op.id::text, v_op.id || ':expired',
            jsonb_build_object('cash_operation_id', v_op.id::text, 'user_id', v_op.user_id::text))
    ON CONFLICT (topic, dedupe_key) DO NOTHING;
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END
$$;

-- A delivery started and neither declared nor reported in time: it may have happened, so nothing
-- is refunded and nothing is handed out again; the operation becomes DISPUTED with a case, and the
-- funds stay reserved (spec ch. 11 "Coupure pendant un retrait", TC-C04).
CREATE FUNCTION app.flag_uncertain_cash_deliveries(p_after_seconds integer) RETURNS integer
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_op record;
  v_count integer := 0;
BEGIN
  IF p_after_seconds IS NULL OR p_after_seconds < 60 THEN
    RAISE EXCEPTION 'INVALID_ARGUMENT: delay of at least 60 seconds' USING ERRCODE = '22023';
  END IF;
  FOR v_op IN
    SELECT c.id, c.location_id, c.currency, c.principal_minor, c.receipt_number,
           c.delivery_started_at, pa.user_id
      FROM app.cash_operations c JOIN app.payment_accounts pa ON pa.id = c.customer_account_id
     WHERE c.kind = 'WITHDRAWAL' AND c.status = 'DELIVERY_IN_PROGRESS'
       AND c.delivery_started_at <= now() - make_interval(secs => p_after_seconds)
     ORDER BY c.id
       FOR UPDATE OF c SKIP LOCKED
  LOOP
    UPDATE app.cash_operations
       SET status = 'DISPUTED', status_reason = 'DELIVERY_TIMEOUT', updated_at = now()
     WHERE id = v_op.id;
    INSERT INTO app.cash_operation_events (operation_id, from_status, to_status, reason)
    VALUES (v_op.id, 'DELIVERY_IN_PROGRESS', 'DISPUTED', 'DELIVERY_TIMEOUT');
    INSERT INTO app.disputes (reference, category, opened_via, customer_user_id, cash_operation_id,
                              agent_point_id, occurred_at, currency, amount_minor, receipt_reference,
                              description)
    VALUES ('DS-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10)),
            'CASH_DELIVERY_UNCERTAIN', 'SYSTEM', v_op.user_id, v_op.id, v_op.location_id,
            v_op.delivery_started_at, v_op.currency, v_op.principal_minor, v_op.receipt_number,
            'Delivery started and not declared in time; no refund and no second delivery.')
    ON CONFLICT DO NOTHING;
    INSERT INTO app.outbox_events (topic, aggregate_type, aggregate_id, dedupe_key, payload)
    VALUES ('cash_withdrawal.disputed', 'cash_operation', v_op.id::text, v_op.id || ':disputed',
            jsonb_build_object('cash_operation_id', v_op.id::text, 'user_id', v_op.user_id::text))
    ON CONFLICT (topic, dedupe_key) DO NOTHING;
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END
$$;

-- ---------------------------------------------------------------------------------------------
-- Privileges (no DELETE; nothing here is ever removed).
-- ---------------------------------------------------------------------------------------------
REVOKE ALL ON app.cash_withdrawal_quotes, app.cash_operation_events, app.withdrawal_code_attempts,
  app.disputes, app.dispute_evidence FROM PUBLIC;
REVOKE ALL ON FUNCTION app.trg_cash_withdrawal_quote_check(), app.trg_dispute_check(),
  app.trg_dispute_guard() FROM PUBLIC;
GRANT SELECT, INSERT ON app.cash_withdrawal_quotes, app.cash_operation_events,
  app.withdrawal_code_attempts, app.disputes, app.dispute_evidence TO aurelius_app;
-- Withdrawals progress; deposits stay immutable (the guard refuses their updates).
GRANT UPDATE (status, status_reason, till_id, operator_user_id, accepted_at, delivery_started_at,
  delivery_declared_at, journal_transaction_id, commission_transaction_id, completed_at,
  code_attempts, updated_at) ON app.cash_operations TO aurelius_app;
