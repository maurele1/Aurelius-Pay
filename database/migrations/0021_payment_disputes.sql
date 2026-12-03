-- Disputes beyond cash (spec ch. 23 "Typologie de litiges", ADR-0022).
--   1. New categories about a customer's own payment order: duplicate payment, wrong beneficiary,
--      bill not reconciled, unexpected fees, service not provided. The amount in dispute is taken
--      from the order by the database, never from the client: the whole debit, or only the fees
--      and taxes for UNEXPECTED_FEES. A credit stays a two-person request capped at that amount.
--   2. Account compromised and recovery contested: no order needed. Reporting a compromised account
--      restricts the person's own accounts at once (API, same transaction); only support lifts the
--      restriction, with a LIFT_RESTRICTION decision written in the same transaction.
--   3. Card contestation is not a category: there is no payment card product.

-- ---------------------------------------------------------------------------------------------
-- 1. Categories and the link to a payment order
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.disputes
  ADD COLUMN payment_order_id uuid REFERENCES app.payment_orders (id);

ALTER TABLE app.disputes DROP CONSTRAINT disputes_category_check;
ALTER TABLE app.disputes ADD CONSTRAINT disputes_category_check CHECK (category IN (
  'DEPOSIT_NOT_CREDITED', 'CASH_NOT_RECEIVED', 'INCORRECT_AMOUNT', 'CASH_DELIVERY_UNCERTAIN',
  'DUPLICATE_PAYMENT', 'WRONG_BENEFICIARY', 'BILL_NOT_RECONCILED', 'UNEXPECTED_FEES',
  'SERVICE_NOT_PROVIDED', 'ACCOUNT_COMPROMISED', 'RECOVERY_CONTESTED'));

-- A payment case names one order of the customer; a cash case never names an order.
ALTER TABLE app.disputes ADD CONSTRAINT disputes_payment_link CHECK (
  (category NOT IN ('DUPLICATE_PAYMENT', 'WRONG_BENEFICIARY', 'BILL_NOT_RECONCILED',
                    'UNEXPECTED_FEES', 'SERVICE_NOT_PROVIDED') OR payment_order_id IS NOT NULL)
  AND (category NOT IN ('DEPOSIT_NOT_CREDITED', 'CASH_NOT_RECEIVED', 'INCORRECT_AMOUNT',
                        'CASH_DELIVERY_UNCERTAIN') OR payment_order_id IS NULL)
  AND (category NOT IN ('ACCOUNT_COMPROMISED', 'RECOVERY_CONTESTED') OR cash_operation_id IS NULL)
  AND NOT (payment_order_id IS NOT NULL AND cash_operation_id IS NOT NULL));

-- One open case per order, and one open "account compromised" case per person.
CREATE UNIQUE INDEX disputes_one_open_per_order ON app.disputes (payment_order_id)
  WHERE payment_order_id IS NOT NULL AND status IN ('OPEN', 'UNDER_REVIEW');
CREATE UNIQUE INDEX disputes_one_open_compromised ON app.disputes (customer_user_id)
  WHERE category = 'ACCOUNT_COMPROMISED' AND status IN ('OPEN', 'UNDER_REVIEW');
CREATE INDEX disputes_order_idx ON app.disputes (payment_order_id) WHERE payment_order_id IS NOT NULL;

CREATE OR REPLACE FUNCTION app.trg_dispute_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_op record;
  v_order record;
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

  IF NEW.payment_order_id IS NOT NULL THEN
    SELECT o.*, pa.user_id AS payer_user_id, pa.organization_id AS payer_org INTO v_order
      FROM app.payment_orders o JOIN app.payment_accounts pa ON pa.id = o.payer_account_id
     WHERE o.id = NEW.payment_order_id;
    -- Only the person who paid, from their own account, about a payment that was made.
    IF v_order.payer_user_id IS DISTINCT FROM NEW.customer_user_id OR v_order.payer_org IS NOT NULL
       OR NEW.opened_via <> 'CUSTOMER' THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a case is about the customer''s own payment'
        USING ERRCODE = 'AP018';
    END IF;
    IF v_order.status <> 'COMPLETED' THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: only a completed payment is disputed' USING ERRCODE = 'AP018';
    END IF;
    IF NEW.category = 'BILL_NOT_RECONCILED' AND v_order.operation_type <> 'BILL_PAYMENT' THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: not a bill payment' USING ERRCODE = 'AP018';
    END IF;
    IF NEW.category = 'SERVICE_NOT_PROVIDED'
       AND v_order.operation_type NOT IN ('MERCHANT_PAYMENT', 'BILL_PAYMENT') THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: not a payment for a service' USING ERRCODE = 'AP018';
    END IF;
    IF NEW.category = 'UNEXPECTED_FEES' AND v_order.fee_minor + v_order.tax_total_minor = 0 THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: this payment had no fees or taxes' USING ERRCODE = 'AP018';
    END IF;
    -- The amount in dispute comes from the order, whatever the client sent.
    NEW.currency := v_order.currency;
    NEW.amount_minor := CASE NEW.category
      WHEN 'UNEXPECTED_FEES' THEN v_order.fee_minor + v_order.tax_total_minor
      ELSE v_order.total_debit_minor END;
    NEW.occurred_at := v_order.completed_at;
  ELSIF NEW.category IN ('ACCOUNT_COMPROMISED', 'RECOVERY_CONTESTED') THEN
    -- No order: nothing to credit unless an order is named (see the guard below).
    NEW.currency := NULL;
    NEW.amount_minor := NULL;
  END IF;
  RETURN NEW;
END
$$;

-- The cap of a credit is the amount in dispute; a case with no amount is never credited.
CREATE OR REPLACE FUNCTION app.trg_dispute_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_fixed text[] := ARRAY['status', 'updated_at', 'assigned_to', 'resolution', 'decided_at',
                          'credit_request_id', 'credit_minor', 'credit_transaction_id'];
  v_cap bigint;
BEGIN
  IF TG_OP = 'DELETE' OR (to_jsonb(NEW) - v_fixed) <> (to_jsonb(OLD) - v_fixed) THEN
    RAISE EXCEPTION 'DISPUTE_IMMUTABLE: a case is never rewritten' USING ERRCODE = 'AP014';
  END IF;
  IF OLD.status IN ('RESOLVED', 'REJECTED') AND to_jsonb(NEW) - 'updated_at' <> to_jsonb(OLD) - 'updated_at' THEN
    RAISE EXCEPTION 'DISPUTE_IMMUTABLE: a decided case is final' USING ERRCODE = 'AP014';
  END IF;
  IF NEW.status = 'UNDER_REVIEW' AND OLD.status = 'OPEN'
     AND (NEW.assigned_to IS NULL OR NOT app.ops_review_exists('DISPUTE', OLD.id, 'TAKE')) THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: support takes a case' USING ERRCODE = 'AP017';
  END IF;
  IF NEW.status = 'REJECTED' AND OLD.status <> 'REJECTED'
     AND NOT app.ops_review_exists('DISPUTE', OLD.id, 'REJECT') THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: support rejects a case' USING ERRCODE = 'AP017';
  END IF;
  IF NEW.resolution = 'NO_CREDIT' AND OLD.resolution IS NULL
     AND NOT app.ops_review_exists('DISPUTE', OLD.id, 'CLOSE_NO_CREDIT') THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: support closes a case' USING ERRCODE = 'AP017';
  END IF;
  IF NEW.resolution = 'CREDITED' AND OLD.resolution IS NULL THEN
    IF NOT app.ops_request_approved(NEW.credit_request_id, 'DISPUTE_CREDIT', OLD.id) THEN
      RAISE EXCEPTION 'APPROVAL_REQUIRED: a credit is approved by finance' USING ERRCODE = 'AP017';
    END IF;
    v_cap := coalesce(OLD.amount_minor, (SELECT principal_minor FROM app.cash_operations
                                          WHERE id = OLD.cash_operation_id));
    IF v_cap IS NULL OR NEW.credit_minor > v_cap THEN
      RAISE EXCEPTION 'CREDIT_TOO_HIGH: at most the amount in dispute' USING ERRCODE = 'AP017';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

-- ---------------------------------------------------------------------------------------------
-- 2. Lifting the restriction of a compromised account: a support decision, in the same
--    transaction. The schema owner (migrations, incident steps) is not concerned.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.ops_reviews DROP CONSTRAINT ops_reviews_check;
ALTER TABLE app.ops_reviews ADD CONSTRAINT ops_reviews_check CHECK (CASE case_type
  WHEN 'RISK_REVIEW' THEN decision IN ('CAPTURE', 'RELEASE')
  WHEN 'KYC' THEN decision IN ('APPROVE', 'REJECT')
  WHEN 'KYB' THEN decision IN ('APPROVE', 'REJECT')
  WHEN 'RECOVERY' THEN decision = 'REJECT'
  WHEN 'DISPUTE' THEN decision IN ('TAKE', 'NOTE', 'REJECT', 'CLOSE_NO_CREDIT', 'LIFT_RESTRICTION')
  WHEN 'RECONCILIATION' THEN decision IN ('TAKE', 'NOTE')
END);
-- Lifting a restriction is a step on a case, not its final decision.
DROP INDEX app.ops_reviews_one_final;
CREATE UNIQUE INDEX ops_reviews_one_final ON app.ops_reviews (case_type, case_id)
  WHERE decision NOT IN ('TAKE', 'NOTE', 'LIFT_RESTRICTION');

CREATE FUNCTION app.trg_restriction_lift_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF OLD.status = 'RESTRICTED' AND NEW.status = 'ACTIVE' AND current_user = 'aurelius_app'
     AND NOT EXISTS (
       SELECT 1 FROM app.ops_reviews r JOIN app.disputes d ON d.id = r.case_id
        WHERE r.case_type = 'DISPUTE' AND r.decision = 'LIFT_RESTRICTION'
          AND d.category = 'ACCOUNT_COMPROMISED' AND d.customer_user_id = NEW.user_id
          AND r.at = now()) THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: support lifts a restriction' USING ERRCODE = 'AP017';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER payment_accounts_restriction_lift BEFORE UPDATE OF status ON app.payment_accounts
  FOR EACH ROW EXECUTE FUNCTION app.trg_restriction_lift_guard();

REVOKE ALL ON FUNCTION app.trg_restriction_lift_guard() FROM PUBLIC;
