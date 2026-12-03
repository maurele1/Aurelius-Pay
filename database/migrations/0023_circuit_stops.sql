-- Emergency stop per circuit (spec ch. 22 "Déploiement", ADR-0024). An emergency stop suspends the
-- new debits of one circuit while consultation, orders already engaged and claims continue.
--   * One authorized person (FRAUD or FINANCE) stops a circuit at once.
--   * Reopening takes two people: a CIRCUIT_REOPEN request prepared by FINANCE and approved by
--     FRAUD, never by the initiator (two-person rule, spec ch. 4).
--   * The database refuses the start of a new debit on a stopped circuit (AP021), whatever the API
--     does: a new quote, the authorization of an order, a cash operation, a refund or a salary
--     payment. What was authorized before the stop goes on to its end.
--   * Every stop and reopening is kept in an append-only history.

CREATE TABLE app.circuits (
  circuit            text        PRIMARY KEY CHECK (circuit IN (
                       'INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT', 'GROUP_CONTRIBUTION',
                       'REFUND', 'CASH_DEPOSIT', 'CASH_WITHDRAWAL', 'PAYROLL')),
  stopped            boolean     NOT NULL DEFAULT false,
  reason             text        CHECK (reason IS NULL OR length(reason) BETWEEN 5 AND 500),
  changed_by         uuid        REFERENCES app.staff_members (user_id),
  changed_at         timestamptz NOT NULL DEFAULT now(),
  -- The approved request that reopened the circuit, for a reopening.
  reopen_request_id  uuid        REFERENCES app.ops_requests (id),
  CHECK (NOT stopped OR (reason IS NOT NULL AND changed_by IS NOT NULL AND reopen_request_id IS NULL))
);
INSERT INTO app.circuits (circuit) VALUES
  ('INTERNAL_TRANSFER'), ('MERCHANT_PAYMENT'), ('BILL_PAYMENT'), ('GROUP_CONTRIBUTION'),
  ('REFUND'), ('CASH_DEPOSIT'), ('CASH_WITHDRAWAL'), ('PAYROLL');

CREATE TABLE app.circuit_events (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  circuit       text        NOT NULL REFERENCES app.circuits (circuit),
  action        text        NOT NULL CHECK (action IN ('STOP', 'REOPEN')),
  reason        text        NOT NULL,
  staff_user_id uuid        NOT NULL REFERENCES app.staff_members (user_id),
  -- A request reopens a circuit once.
  request_id    uuid        UNIQUE REFERENCES app.ops_requests (id),
  at            timestamptz NOT NULL DEFAULT now(),
  CHECK ((action = 'REOPEN') = (request_id IS NOT NULL))
);
CREATE INDEX circuit_events_circuit_idx ON app.circuit_events (circuit, at DESC);
CREATE TRIGGER circuit_events_append_only BEFORE UPDATE OR DELETE ON app.circuit_events
  FOR EACH ROW EXECUTE FUNCTION ledger.trg_append_only();

-- ---------------------------------------------------------------------------------------------
-- 1. Reopening is a two-person request.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.ops_requests DROP CONSTRAINT ops_requests_kind_check;
ALTER TABLE app.ops_requests ADD CONSTRAINT ops_requests_kind_check CHECK (kind IN (
  'STAFF_ENROLLMENT', 'ROLE_GRANT', 'ROLE_REVOKE', 'STAFF_SUSPEND', 'RECOVERY_APPROVAL', 'DISPUTE_CREDIT',
  'FEE_RULE_CHANGE', 'TAX_RULE_CHANGE', 'ADJUSTMENT', 'RECONCILIATION_CLOSE', 'CIRCUIT_REOPEN'));
ALTER TABLE app.ops_requests ADD CONSTRAINT ops_requests_circuit CHECK (
  kind <> 'CIRCUIT_REOPEN' OR payload ? 'circuit');
CREATE UNIQUE INDEX ops_requests_one_pending_reopen ON app.ops_requests ((payload ->> 'circuit'))
  WHERE kind = 'CIRCUIT_REOPEN' AND status = 'PENDING';

CREATE OR REPLACE FUNCTION app.ops_request_role(p_kind text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_kind
    WHEN 'STAFF_ENROLLMENT' THEN 'ACCESS_ADMIN'
    WHEN 'ROLE_GRANT' THEN 'ACCESS_ADMIN'
    WHEN 'ROLE_REVOKE' THEN 'ACCESS_ADMIN'
    WHEN 'STAFF_SUSPEND' THEN 'ACCESS_ADMIN'
    WHEN 'RECOVERY_APPROVAL' THEN 'COMPLIANCE'
    WHEN 'DISPUTE_CREDIT' THEN 'FINANCE'
    WHEN 'FEE_RULE_CHANGE' THEN 'FINANCE'
    WHEN 'TAX_RULE_CHANGE' THEN 'COMPLIANCE'
    WHEN 'ADJUSTMENT' THEN 'FINANCE'
    WHEN 'RECONCILIATION_CLOSE' THEN 'FINANCE'
    WHEN 'CIRCUIT_REOPEN' THEN 'FRAUD'
  END
$$;

CREATE OR REPLACE FUNCTION app.ops_request_initiator_role(p_kind text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_kind
    WHEN 'RECOVERY_APPROVAL' THEN 'SUPPORT'
    WHEN 'DISPUTE_CREDIT' THEN 'SUPPORT'
    WHEN 'TAX_RULE_CHANGE' THEN 'FINANCE'
    WHEN 'CIRCUIT_REOPEN' THEN 'FINANCE'
    ELSE app.ops_request_role(p_kind)
  END
$$;

-- ---------------------------------------------------------------------------------------------
-- 2. Stopping and reopening, as the database allows them.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION app.trg_circuit_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_req app.ops_requests;
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'CIRCUIT_IMMUTABLE: circuits are neither added nor removed here' USING ERRCODE = 'AP017';
  END IF;
  IF NEW.circuit <> OLD.circuit OR NEW.stopped = OLD.stopped THEN
    RAISE EXCEPTION 'CIRCUIT_IMMUTABLE: a circuit is only stopped or reopened' USING ERRCODE = 'AP017';
  END IF;
  NEW.changed_at := now();
  IF NEW.stopped THEN
    IF NOT (app.staff_has_role(NEW.changed_by, 'FRAUD') OR app.staff_has_role(NEW.changed_by, 'FINANCE')) THEN
      RAISE EXCEPTION 'ROLE_REQUIRED: FRAUD or FINANCE stops a circuit' USING ERRCODE = 'AP017';
    END IF;
    NEW.reopen_request_id := NULL;
    RETURN NEW;
  END IF;
  -- Reopening: only as the effect of an approved request about this circuit, made after the stop.
  SELECT * INTO v_req FROM app.ops_requests WHERE id = NEW.reopen_request_id;
  IF v_req.id IS NULL OR v_req.kind <> 'CIRCUIT_REOPEN' OR v_req.status <> 'APPROVED'
     OR v_req.payload ->> 'circuit' <> NEW.circuit OR v_req.created_at < OLD.changed_at
     OR v_req.decided_by IS DISTINCT FROM NEW.changed_by THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: reopening a circuit needs an approved request'
      USING ERRCODE = 'AP017';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER circuits_guard BEFORE INSERT OR UPDATE OR DELETE ON app.circuits
  FOR EACH ROW EXECUTE FUNCTION app.trg_circuit_guard();

-- The history is written by the database itself; the application role cannot write it.
CREATE FUNCTION app.trg_circuit_history() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
BEGIN
  INSERT INTO app.circuit_events (circuit, action, reason, staff_user_id, request_id)
  VALUES (NEW.circuit, CASE WHEN NEW.stopped THEN 'STOP' ELSE 'REOPEN' END, NEW.reason,
          NEW.changed_by, NEW.reopen_request_id);
  RETURN NULL;
END
$$;
CREATE TRIGGER circuits_history AFTER UPDATE ON app.circuits
  FOR EACH ROW EXECUTE FUNCTION app.trg_circuit_history();

-- ---------------------------------------------------------------------------------------------
-- 3. The start of a new debit on a stopped circuit is refused.
--    The circuit's row is read with a share lock: a stop waits for the debits already starting,
--    and every debit that starts after it sees it.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION app.require_circuit_open(p_circuit text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_stopped boolean;
BEGIN
  SELECT stopped INTO v_stopped FROM app.circuits WHERE circuit = p_circuit FOR SHARE;
  IF v_stopped THEN
    RAISE EXCEPTION 'CIRCUIT_STOPPED: %', p_circuit USING ERRCODE = 'AP021';
  END IF;
END
$$;

CREATE FUNCTION app.trg_circuit_new_debit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Each branch reads only the columns its table has.
  IF TG_TABLE_NAME IN ('payment_quotes', 'payment_orders') THEN
    PERFORM app.require_circuit_open(NEW.operation_type);
  ELSIF TG_TABLE_NAME = 'cash_operations' THEN
    PERFORM app.require_circuit_open('CASH_' || NEW.kind);
  ELSE
    PERFORM app.require_circuit_open(CASE TG_TABLE_NAME
      WHEN 'refund_quotes' THEN 'REFUND'
      WHEN 'refund_orders' THEN 'REFUND'
      WHEN 'cash_deposit_quotes' THEN 'CASH_DEPOSIT'
      WHEN 'cash_withdrawal_quotes' THEN 'CASH_WITHDRAWAL'
      WHEN 'payroll_items' THEN 'PAYROLL'
    END);
  END IF;
  RETURN NEW;
END
$$;

-- Quotes: no new price for a stopped circuit.
CREATE TRIGGER payment_quotes_circuit BEFORE INSERT ON app.payment_quotes
  FOR EACH ROW EXECUTE FUNCTION app.trg_circuit_new_debit();
CREATE TRIGGER refund_quotes_circuit BEFORE INSERT ON app.refund_quotes
  FOR EACH ROW EXECUTE FUNCTION app.trg_circuit_new_debit();
CREATE TRIGGER cash_deposit_quotes_circuit BEFORE INSERT ON app.cash_deposit_quotes
  FOR EACH ROW EXECUTE FUNCTION app.trg_circuit_new_debit();
CREATE TRIGGER cash_withdrawal_quotes_circuit BEFORE INSERT ON app.cash_withdrawal_quotes
  FOR EACH ROW EXECUTE FUNCTION app.trg_circuit_new_debit();
-- Authorizations: an order quoted before the stop is not authorized after it.
CREATE TRIGGER payment_orders_circuit BEFORE UPDATE OF status ON app.payment_orders
  FOR EACH ROW WHEN (OLD.status = 'AWAITING_AUTHORIZATION'
                     AND NEW.status IN ('AUTHORIZED', 'AWAITING_REVIEW', 'PROCESSING', 'COMPLETED'))
  EXECUTE FUNCTION app.trg_circuit_new_debit();
CREATE TRIGGER refund_orders_circuit BEFORE UPDATE OF status ON app.refund_orders
  FOR EACH ROW WHEN (OLD.status = 'AWAITING_AUTHORIZATION' AND NEW.status = 'COMPLETED')
  EXECUTE FUNCTION app.trg_circuit_new_debit();
CREATE TRIGGER cash_operations_circuit BEFORE INSERT ON app.cash_operations
  FOR EACH ROW EXECUTE FUNCTION app.trg_circuit_new_debit();
CREATE TRIGGER payroll_items_circuit BEFORE UPDATE OF status ON app.payroll_items
  FOR EACH ROW WHEN (OLD.status = 'PENDING' AND NEW.status = 'PAID')
  EXECUTE FUNCTION app.trg_circuit_new_debit();

REVOKE ALL ON app.circuits, app.circuit_events FROM PUBLIC;
GRANT SELECT ON app.circuits, app.circuit_events TO aurelius_app;
GRANT UPDATE (stopped, reason, changed_by, reopen_request_id) ON app.circuits TO aurelius_app;
REVOKE ALL ON FUNCTION app.trg_circuit_guard(), app.trg_circuit_history(),
  app.trg_circuit_new_debit(), app.require_circuit_open(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.require_circuit_open(text) TO aurelius_app;
