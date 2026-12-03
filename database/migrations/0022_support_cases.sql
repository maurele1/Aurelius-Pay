-- Support cases (spec ch. 23 "Assistance client", ADR-0023). The customer chooses the operation
-- concerned (or none, for a general question) and writes; support answers in the case. Support
-- sees that one operation, never the rest of the customer's spending, and never needs the PIN or
-- to sign in as the customer. Messages are append-only; every opening of a case by staff is in
-- the staff access log. No money moves here: a claim for money is a dispute (ADR-0009, ADR-0022).

CREATE TABLE app.support_cases (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  reference         text        NOT NULL UNIQUE CHECK (reference ~ '^SC-[0-9A-Z]{10}$'),
  customer_user_id  uuid        NOT NULL REFERENCES app.users (id),
  -- The kinds of the customer's activity (GET /activity), or NONE.
  subject_kind      text        NOT NULL CHECK (subject_kind IN (
                      'PAYMENT', 'REFUND', 'CASH_DEPOSIT', 'CASH_WITHDRAWAL', 'SALARY', 'NONE')),
  subject_id        uuid,
  topic             text        NOT NULL CHECK (topic IN (
                      'STATUS', 'RECEIPT', 'AMOUNT', 'ACCOUNT', 'OTHER')),
  -- OPEN: waiting for support; IN_PROGRESS: taken; ANSWERED: waiting for the customer.
  status            text        NOT NULL DEFAULT 'OPEN'
                                CHECK (status IN ('OPEN', 'IN_PROGRESS', 'ANSWERED', 'CLOSED')),
  assigned_to       uuid        REFERENCES app.staff_members (user_id),
  closed_at         timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CHECK ((subject_kind = 'NONE') = (subject_id IS NULL)),
  CHECK ((status = 'CLOSED') = (closed_at IS NOT NULL)),
  CHECK (status = 'OPEN' OR assigned_to IS NOT NULL)
);
CREATE INDEX support_cases_customer_idx ON app.support_cases (customer_user_id, created_at DESC);
CREATE INDEX support_cases_open_idx ON app.support_cases (status, created_at)
  WHERE status <> 'CLOSED';

/** True when the operation is the customer's own, as their activity shows it. */
CREATE FUNCTION app.support_subject_is_own(p_user uuid, p_kind text, p_id uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = app, pg_temp AS $$
  SELECT CASE p_kind
    WHEN 'NONE' THEN p_id IS NULL
    WHEN 'PAYMENT' THEN EXISTS (
      SELECT 1 FROM app.payment_orders o
        JOIN app.payment_accounts pa ON pa.id IN (o.payer_account_id, o.payee_account_id)
       WHERE o.id = p_id AND pa.user_id = p_user AND pa.organization_id IS NULL
         AND (pa.id = o.payer_account_id OR o.status = 'COMPLETED'))
    WHEN 'REFUND' THEN EXISTS (
      SELECT 1 FROM app.refund_orders r JOIN app.payment_accounts pa ON pa.id = r.payee_account_id
       WHERE r.id = p_id AND pa.user_id = p_user AND pa.organization_id IS NULL)
    WHEN 'CASH_DEPOSIT' THEN EXISTS (
      SELECT 1 FROM app.cash_operations c JOIN app.payment_accounts pa ON pa.id = c.customer_account_id
       WHERE c.id = p_id AND c.kind = 'DEPOSIT' AND pa.user_id = p_user)
    WHEN 'CASH_WITHDRAWAL' THEN EXISTS (
      SELECT 1 FROM app.cash_operations c JOIN app.payment_accounts pa ON pa.id = c.customer_account_id
       WHERE c.id = p_id AND c.kind = 'WITHDRAWAL' AND pa.user_id = p_user)
    WHEN 'SALARY' THEN EXISTS (
      SELECT 1 FROM app.payroll_items i JOIN app.payment_accounts pa ON pa.id = i.payee_account_id
       WHERE i.id = p_id AND pa.user_id = p_user AND i.status = 'PAID')
    ELSE false
  END
$$;

CREATE FUNCTION app.trg_support_case_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF NOT app.support_subject_is_own(NEW.customer_user_id, NEW.subject_kind, NEW.subject_id) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a case is about the customer''s own operation'
      USING ERRCODE = 'AP018';
  END IF;
  IF NEW.status <> 'OPEN' OR NEW.assigned_to IS NOT NULL THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: a case starts OPEN' USING ERRCODE = 'AP007';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER support_cases_check BEFORE INSERT ON app.support_cases
  FOR EACH ROW EXECUTE FUNCTION app.trg_support_case_check();

-- What a case is about never changes; support takes it, then closes it with a recorded decision.
CREATE FUNCTION app.trg_support_case_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_fixed text[] := ARRAY['status', 'assigned_to', 'closed_at', 'updated_at'];
BEGIN
  IF TG_OP = 'DELETE' OR (to_jsonb(NEW) - v_fixed) <> (to_jsonb(OLD) - v_fixed) THEN
    RAISE EXCEPTION 'SUPPORT_CASE_IMMUTABLE: a case is never rewritten' USING ERRCODE = 'AP014';
  END IF;
  IF OLD.status = 'CLOSED' AND NEW.status <> 'CLOSED' THEN
    RAISE EXCEPTION 'SUPPORT_CASE_IMMUTABLE: a closed case is final' USING ERRCODE = 'AP014';
  END IF;
  IF OLD.assigned_to IS NULL AND NEW.assigned_to IS NOT NULL
     AND NOT app.ops_review_exists('SUPPORT', OLD.id, 'TAKE') THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: support takes a case' USING ERRCODE = 'AP017';
  END IF;
  IF OLD.assigned_to IS NOT NULL AND NEW.assigned_to IS DISTINCT FROM OLD.assigned_to THEN
    RAISE EXCEPTION 'SUPPORT_CASE_IMMUTABLE: a taken case keeps its owner' USING ERRCODE = 'AP014';
  END IF;
  IF NEW.status = 'CLOSED' AND OLD.status <> 'CLOSED'
     AND NOT app.ops_review_exists('SUPPORT', OLD.id, 'CLOSE') THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: support closes a case' USING ERRCODE = 'AP017';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER support_cases_guard BEFORE UPDATE OR DELETE ON app.support_cases
  FOR EACH ROW EXECUTE FUNCTION app.trg_support_case_guard();

CREATE TABLE app.support_messages (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id         uuid        NOT NULL REFERENCES app.support_cases (id),
  author_user_id  uuid        NOT NULL REFERENCES app.users (id),
  from_staff      boolean     NOT NULL,
  body            text        NOT NULL CHECK (length(body) BETWEEN 1 AND 1000),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX support_messages_case_idx ON app.support_messages (case_id, created_at);
CREATE TRIGGER support_messages_append_only BEFORE UPDATE OR DELETE ON app.support_messages
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

-- The customer writes in their own case only; staff write as a staff member with the SUPPORT role.
CREATE FUNCTION app.trg_support_message_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_case app.support_cases;
BEGIN
  SELECT * INTO v_case FROM app.support_cases WHERE id = NEW.case_id;
  IF v_case.status = 'CLOSED' THEN
    RAISE EXCEPTION 'SUPPORT_CASE_IMMUTABLE: a closed case takes no message' USING ERRCODE = 'AP014';
  END IF;
  IF NEW.from_staff THEN
    IF NOT app.staff_has_role(NEW.author_user_id, 'SUPPORT')
       OR app.staff_own_account(NEW.author_user_id, v_case.customer_user_id) THEN
      RAISE EXCEPTION 'ROLE_REQUIRED: SUPPORT answers a case' USING ERRCODE = 'AP017';
    END IF;
  ELSIF NEW.author_user_id <> v_case.customer_user_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: only the customer writes in their case' USING ERRCODE = 'AP018';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER support_messages_check BEFORE INSERT ON app.support_messages
  FOR EACH ROW EXECUTE FUNCTION app.trg_support_message_check();

-- ---------------------------------------------------------------------------------------------
-- The support queue: take, reply (the note is the answer the customer reads), close.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.ops_reviews DROP CONSTRAINT ops_reviews_case_type_check;
ALTER TABLE app.ops_reviews ADD CONSTRAINT ops_reviews_case_type_check CHECK (case_type IN (
  'RISK_REVIEW', 'KYC', 'KYB', 'RECOVERY', 'DISPUTE', 'RECONCILIATION', 'CLOSURE', 'DATA_RIGHTS',
  'SUPPORT'));
ALTER TABLE app.ops_reviews DROP CONSTRAINT ops_reviews_check;
ALTER TABLE app.ops_reviews ADD CONSTRAINT ops_reviews_check CHECK (CASE case_type
  WHEN 'RISK_REVIEW' THEN decision IN ('CAPTURE', 'RELEASE')
  WHEN 'KYC' THEN decision IN ('APPROVE', 'REJECT')
  WHEN 'KYB' THEN decision IN ('APPROVE', 'REJECT')
  WHEN 'RECOVERY' THEN decision = 'REJECT'
  WHEN 'DISPUTE' THEN decision IN ('TAKE', 'NOTE', 'REJECT', 'CLOSE_NO_CREDIT', 'LIFT_RESTRICTION')
  WHEN 'RECONCILIATION' THEN decision IN ('TAKE', 'NOTE')
  WHEN 'CLOSURE' THEN decision IN ('CLOSE', 'REJECT')
  WHEN 'DATA_RIGHTS' THEN decision IN ('ANSWER', 'REJECT')
  WHEN 'SUPPORT' THEN decision IN ('TAKE', 'REPLY', 'CLOSE')
END);
DROP INDEX app.ops_reviews_one_final;
CREATE UNIQUE INDEX ops_reviews_one_final ON app.ops_reviews (case_type, case_id)
  WHERE decision NOT IN ('TAKE', 'NOTE', 'LIFT_RESTRICTION', 'REPLY');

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
    WHEN 'SUPPORT' THEN 'SUPPORT'
  END
$$;

REVOKE ALL ON app.support_cases, app.support_messages FROM PUBLIC;
GRANT SELECT, INSERT ON app.support_cases, app.support_messages TO aurelius_app;
GRANT UPDATE (status, assigned_to, closed_at, updated_at) ON app.support_cases TO aurelius_app;
REVOKE ALL ON FUNCTION app.trg_support_case_check(), app.trg_support_case_guard(),
  app.trg_support_message_check() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.support_subject_is_own(uuid, text, uuid) TO aurelius_app;
