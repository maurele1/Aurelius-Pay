-- Phase 8 part 2 (ADR-0014): the operations work queues. Risk reviews, account recovery without a
-- backup code, identity (KYC) and business (KYB) verification, and disputes. Every decision is
-- written by a staff member holding the queue's role, never about their own customer account.
-- Recovery approvals and dispute credits are two-person requests (ADR-0013); the database refuses
-- the effect without the approved request.

-- ---------------------------------------------------------------------------------------------
-- 1. One-person decisions on a case. Append-only; one final decision per case.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.ops_reviews (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  case_type         text        NOT NULL CHECK (case_type IN ('RISK_REVIEW', 'KYC', 'KYB', 'RECOVERY', 'DISPUTE')),
  case_id           uuid        NOT NULL,
  -- The customer the case is about (for a business, the person who opened it).
  customer_user_id  uuid        REFERENCES app.users (id),
  decision          text        NOT NULL,
  note              text        NOT NULL CHECK (length(note) BETWEEN 3 AND 500),
  reviewed_by       uuid        NOT NULL REFERENCES app.staff_members (user_id),
  at                timestamptz NOT NULL DEFAULT now(),
  CHECK (CASE case_type
           WHEN 'RISK_REVIEW' THEN decision IN ('CAPTURE', 'RELEASE')
           WHEN 'KYC' THEN decision IN ('APPROVE', 'REJECT')
           WHEN 'KYB' THEN decision IN ('APPROVE', 'REJECT')
           WHEN 'RECOVERY' THEN decision = 'REJECT'
           WHEN 'DISPUTE' THEN decision IN ('TAKE', 'NOTE', 'REJECT', 'CLOSE_NO_CREDIT')
         END),
  CHECK (case_type = 'RECOVERY' OR customer_user_id IS NOT NULL)
);
CREATE UNIQUE INDEX ops_reviews_one_final ON app.ops_reviews (case_type, case_id)
  WHERE decision NOT IN ('TAKE', 'NOTE');
CREATE INDEX ops_reviews_case_idx ON app.ops_reviews (case_type, case_id, at);
CREATE TRIGGER ops_reviews_append_only BEFORE UPDATE OR DELETE ON app.ops_reviews
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

/** The role that decides each kind of case alone. */
CREATE FUNCTION app.ops_review_role(p_case_type text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_case_type
    WHEN 'RISK_REVIEW' THEN 'FRAUD'
    WHEN 'KYC' THEN 'COMPLIANCE'
    WHEN 'KYB' THEN 'COMPLIANCE'
    WHEN 'RECOVERY' THEN 'SUPPORT'
    WHEN 'DISPUTE' THEN 'SUPPORT'
  END
$$;

/** A staff member never acts on their own customer account (ADR-0013). */
CREATE FUNCTION app.staff_own_account(p_staff uuid, p_customer uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT p_customer IS NOT NULL AND EXISTS (
    SELECT 1 FROM app.staff_members WHERE user_id = p_staff AND customer_user_id = p_customer)
$$;

CREATE FUNCTION app.trg_ops_review_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT app.staff_has_role(NEW.reviewed_by, app.ops_review_role(NEW.case_type)) THEN
    RAISE EXCEPTION 'ROLE_REQUIRED: % decides this case', app.ops_review_role(NEW.case_type)
      USING ERRCODE = 'AP017';
  END IF;
  IF app.staff_own_account(NEW.reviewed_by, NEW.customer_user_id) THEN
    RAISE EXCEPTION 'OWN_ACCOUNT: never on one''s own customer account' USING ERRCODE = 'AP017';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER ops_reviews_check BEFORE INSERT ON app.ops_reviews
  FOR EACH ROW EXECUTE FUNCTION app.trg_ops_review_check();

-- ---------------------------------------------------------------------------------------------
-- 2. Two-person requests about a customer case: recovery approval and dispute credit.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.ops_requests DROP CONSTRAINT ops_requests_kind_check;
ALTER TABLE app.ops_requests ADD CONSTRAINT ops_requests_kind_check CHECK (kind IN (
  'STAFF_ENROLLMENT', 'ROLE_GRANT', 'ROLE_REVOKE', 'STAFF_SUSPEND', 'RECOVERY_APPROVAL', 'DISPUTE_CREDIT'));
ALTER TABLE app.ops_requests
  ADD COLUMN case_id uuid,
  ADD COLUMN customer_user_id uuid REFERENCES app.users (id),
  ADD CONSTRAINT ops_requests_case CHECK (
    (kind IN ('RECOVERY_APPROVAL', 'DISPUTE_CREDIT')) = (case_id IS NOT NULL AND customer_user_id IS NOT NULL));
-- One pending request per case, and a dispute is credited at most once.
CREATE UNIQUE INDEX ops_requests_one_pending_per_case ON app.ops_requests (kind, case_id)
  WHERE status = 'PENDING' AND case_id IS NOT NULL;
CREATE UNIQUE INDEX ops_requests_one_dispute_credit ON app.ops_requests (case_id)
  WHERE kind = 'DISPUTE_CREDIT' AND status = 'APPROVED';

/** The role that approves each kind of request (never the initiator). */
CREATE OR REPLACE FUNCTION app.ops_request_role(p_kind text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_kind
    WHEN 'STAFF_ENROLLMENT' THEN 'ACCESS_ADMIN'
    WHEN 'ROLE_GRANT' THEN 'ACCESS_ADMIN'
    WHEN 'ROLE_REVOKE' THEN 'ACCESS_ADMIN'
    WHEN 'STAFF_SUSPEND' THEN 'ACCESS_ADMIN'
    WHEN 'RECOVERY_APPROVAL' THEN 'COMPLIANCE'
    WHEN 'DISPUTE_CREDIT' THEN 'FINANCE'
  END
$$;

/** The role that prepares each kind of request. */
CREATE FUNCTION app.ops_request_initiator_role(p_kind text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_kind
    WHEN 'RECOVERY_APPROVAL' THEN 'SUPPORT'
    WHEN 'DISPUTE_CREDIT' THEN 'SUPPORT'
    ELSE app.ops_request_role(p_kind)
  END
$$;

CREATE OR REPLACE FUNCTION app.trg_ops_request_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'REQUEST_IMMUTABLE: a request is never deleted' USING ERRCODE = 'AP017';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING' THEN
      RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: requests start PENDING' USING ERRCODE = 'AP017';
    END IF;
    IF NOT app.staff_has_role(NEW.initiated_by, app.ops_request_initiator_role(NEW.kind)) THEN
      RAISE EXCEPTION 'ROLE_REQUIRED: % prepares this request', app.ops_request_initiator_role(NEW.kind)
        USING ERRCODE = 'AP017';
    END IF;
    IF NEW.subject_user_id = NEW.initiated_by THEN
      RAISE EXCEPTION 'SELF_REQUEST: nobody prepares a request about themselves' USING ERRCODE = 'AP017';
    END IF;
    IF app.staff_own_account(NEW.initiated_by, NEW.customer_user_id) THEN
      RAISE EXCEPTION 'OWN_ACCOUNT: never on one''s own customer account' USING ERRCODE = 'AP017';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind <> OLD.kind OR NEW.payload <> OLD.payload OR NEW.reason <> OLD.reason
     OR NEW.initiated_by <> OLD.initiated_by OR NEW.created_at <> OLD.created_at
     OR NEW.expires_at <> OLD.expires_at
     OR NEW.subject_user_id IS DISTINCT FROM OLD.subject_user_id
     OR NEW.case_id IS DISTINCT FROM OLD.case_id
     OR NEW.customer_user_id IS DISTINCT FROM OLD.customer_user_id THEN
    RAISE EXCEPTION 'REQUEST_IMMUTABLE: what was requested never changes' USING ERRCODE = 'AP017';
  END IF;
  IF OLD.status <> 'PENDING' THEN
    -- The effect's result (never a secret) is recorded once, right after the approval.
    IF NEW.status <> OLD.status OR NEW.decided_by IS DISTINCT FROM OLD.decided_by
       OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
       OR NEW.decision_note IS DISTINCT FROM OLD.decision_note
       OR (NEW.result IS DISTINCT FROM OLD.result AND (OLD.result IS NOT NULL OR OLD.status <> 'APPROVED')) THEN
      RAISE EXCEPTION 'REQUEST_IMMUTABLE: a decided request is final' USING ERRCODE = 'AP017';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status = 'APPROVED' OR NEW.status = 'REJECTED' THEN
    -- Two-person rule (spec ch. 4): never the initiator, never the subject.
    IF NEW.decided_by = NEW.initiated_by OR NEW.decided_by = NEW.subject_user_id THEN
      RAISE EXCEPTION 'SELF_APPROVAL: the initiator or the subject cannot decide' USING ERRCODE = 'AP017';
    END IF;
    IF NOT app.staff_has_role(NEW.decided_by, app.ops_request_role(NEW.kind)) THEN
      RAISE EXCEPTION 'ROLE_REQUIRED: % approves this request', app.ops_request_role(NEW.kind)
        USING ERRCODE = 'AP017';
    END IF;
    IF app.staff_own_account(NEW.decided_by, NEW.customer_user_id) THEN
      RAISE EXCEPTION 'OWN_ACCOUNT: never on one''s own customer account' USING ERRCODE = 'AP017';
    END IF;
    IF NEW.status = 'APPROVED' AND OLD.expires_at <= now() THEN
      RAISE EXCEPTION 'REQUEST_EXPIRED: an expired request is not approved' USING ERRCODE = 'AP017';
    END IF;
  ELSIF NEW.status = 'CANCELLED' THEN
    IF NEW.decided_by <> NEW.initiated_by THEN
      RAISE EXCEPTION 'NOT_INITIATOR: only the initiator cancels' USING ERRCODE = 'AP017';
    END IF;
  ELSIF NEW.status = 'EXPIRED' THEN
    IF OLD.expires_at > now() THEN
      RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: not expired yet' USING ERRCODE = 'AP017';
    END IF;
  ELSIF NEW.status = 'PENDING' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'REQUEST_IMMUTABLE: a pending request changes only by a decision' USING ERRCODE = 'AP017';
  END IF;
  RETURN NEW;
END;
$$;

/** An approved request of this kind about this case exists. */
CREATE FUNCTION app.ops_request_approved(p_id uuid, p_kind text, p_case uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM app.ops_requests
                  WHERE id = p_id AND kind = p_kind AND case_id = p_case AND status = 'APPROVED')
$$;

CREATE FUNCTION app.ops_review_exists(p_case_type text, p_case uuid, p_decision text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM app.ops_reviews
                  WHERE case_type = p_case_type AND case_id = p_case AND decision = p_decision)
$$;

-- ---------------------------------------------------------------------------------------------
-- 3. Risk reviews. A held order goes on (AWAITING_REVIEW -> AUTHORIZED, then the hold is
--    captured, never a second debit) only after a CAPTURE decision; RELEASE ends it as FAILED.
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.trg_payment_order_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_ok boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'AWAITING_AUTHORIZATION' THEN
      RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: orders start at AWAITING_AUTHORIZATION' USING ERRCODE = 'AP007';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - 'status' - 'status_reason' - 'risk_outcome' - 'hold_id' - 'journal_transaction_id'
        - 'authorized_at' - 'completed_at' - 'updated_at')
     <> (to_jsonb(OLD) - 'status' - 'status_reason' - 'risk_outcome' - 'hold_id' - 'journal_transaction_id'
        - 'authorized_at' - 'completed_at' - 'updated_at') THEN
    RAISE EXCEPTION 'ORDER_IMMUTABLE: parties and amounts never change' USING ERRCODE = 'AP007';
  END IF;
  IF OLD.journal_transaction_id IS NOT NULL AND NEW.journal_transaction_id IS DISTINCT FROM OLD.journal_transaction_id THEN
    RAISE EXCEPTION 'ORDER_IMMUTABLE: ledger link never changes' USING ERRCODE = 'AP007';
  END IF;
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  v_ok := CASE OLD.status
    WHEN 'AWAITING_AUTHORIZATION' THEN NEW.status IN ('AUTHORIZED', 'AWAITING_REVIEW', 'CANCELLED', 'EXPIRED', 'FAILED')
    WHEN 'AWAITING_REVIEW'        THEN NEW.status IN ('AWAITING_AUTHORIZATION', 'CANCELLED', 'EXPIRED', 'FAILED')
                                       OR (NEW.status = 'AUTHORIZED'
                                           AND app.ops_review_exists('RISK_REVIEW', OLD.id, 'CAPTURE'))
    WHEN 'AUTHORIZED'             THEN NEW.status IN ('PROCESSING', 'CANCELLED', 'EXPIRED')
    WHEN 'PROCESSING'             THEN NEW.status IN ('COMPLETED', 'FAILED')
    ELSE false
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: % -> %', OLD.status, NEW.status USING ERRCODE = 'AP007';
  END IF;
  IF OLD.status = 'AWAITING_REVIEW' AND NEW.status_reason = 'RISK_REJECTED'
     AND NOT app.ops_review_exists('RISK_REVIEW', OLD.id, 'RELEASE') THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: a review is rejected by a fraud analyst' USING ERRCODE = 'AP017';
  END IF;
  RETURN NEW;
END
$$;

-- ---------------------------------------------------------------------------------------------
-- 4. Recovery without a backup code. The customer keeps a case secret (only its hash is stored)
--    to collect, once, the recovery token after a second staff member approved the case.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.recovery_cases
  ADD COLUMN case_secret_hash     text UNIQUE,
  ADD COLUMN approved_by_request  uuid REFERENCES app.ops_requests (id),
  ADD COLUMN decided_at           timestamptz,
  ADD COLUMN token_issued_at      timestamptz;

CREATE FUNCTION app.trg_recovery_case_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'RECOVERY_IMMUTABLE: a recovery case is never deleted' USING ERRCODE = 'AP017';
  END IF;
  IF NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.method <> OLD.method
     OR NEW.case_secret_hash IS DISTINCT FROM OLD.case_secret_hash
     OR (OLD.approved_by_request IS NOT NULL AND NEW.approved_by_request IS DISTINCT FROM OLD.approved_by_request)
     OR (OLD.token_issued_at IS NOT NULL AND NEW.token_issued_at IS DISTINCT FROM OLD.token_issued_at) THEN
    RAISE EXCEPTION 'RECOVERY_IMMUTABLE: a recovery case is never rewritten' USING ERRCODE = 'AP017';
  END IF;
  IF OLD.method = 'IDENTITY_REVIEW' AND OLD.status = 'REVIEW_REQUIRED' AND NEW.status <> OLD.status THEN
    IF NEW.status = 'APPROVED' THEN
      IF NEW.user_id IS NULL OR NOT app.ops_request_approved(NEW.approved_by_request, 'RECOVERY_APPROVAL', NEW.id) THEN
        RAISE EXCEPTION 'APPROVAL_REQUIRED: two staff members approve a recovery without a backup code'
          USING ERRCODE = 'AP017';
      END IF;
    ELSIF NEW.status = 'REJECTED' THEN
      IF NOT app.ops_review_exists('RECOVERY', NEW.id, 'REJECT') THEN
        RAISE EXCEPTION 'APPROVAL_REQUIRED: a recovery is rejected by support' USING ERRCODE = 'AP017';
      END IF;
    ELSE
      RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: % -> %', OLD.status, NEW.status USING ERRCODE = 'AP017';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER recovery_cases_guard BEFORE UPDATE OR DELETE ON app.recovery_cases
  FOR EACH ROW EXECUTE FUNCTION app.trg_recovery_case_guard();

-- ---------------------------------------------------------------------------------------------
-- 5. KYC and KYB: a submission left PENDING by the verifier is decided by compliance only.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION app.trg_kyc_decision_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'payment_accounts' THEN
    IF OLD.kyc_status = 'PENDING' AND NEW.kyc_status <> 'PENDING'
       AND NOT app.ops_review_exists('KYC', OLD.id,
                                     CASE NEW.kyc_status WHEN 'VERIFIED' THEN 'APPROVE' ELSE 'REJECT' END) THEN
      RAISE EXCEPTION 'APPROVAL_REQUIRED: compliance decides a pending identity check' USING ERRCODE = 'AP017';
    END IF;
  ELSIF OLD.kyb_status = 'PENDING' AND NEW.kyb_status <> 'PENDING'
        AND NOT app.ops_review_exists('KYB', OLD.id,
                                      CASE NEW.kyb_status WHEN 'VERIFIED' THEN 'APPROVE' ELSE 'REJECT' END) THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: compliance decides a pending business check' USING ERRCODE = 'AP017';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER payment_accounts_kyc_decision BEFORE UPDATE OF kyc_status ON app.payment_accounts
  FOR EACH ROW EXECUTE FUNCTION app.trg_kyc_decision_guard();
CREATE TRIGGER organizations_kyb_decision BEFORE UPDATE OF kyb_status ON app.organizations
  FOR EACH ROW EXECUTE FUNCTION app.trg_kyc_decision_guard();

-- ---------------------------------------------------------------------------------------------
-- 6. Disputes: taken, then rejected, closed without money, or credited after a two-person
--    request (from the Losses and returns account, at most the amount in dispute).
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.disputes
  ADD COLUMN assigned_to            uuid REFERENCES app.staff_members (user_id),
  ADD COLUMN resolution             text CHECK (resolution IN ('NO_CREDIT', 'CREDITED')),
  ADD COLUMN decided_at             timestamptz,
  ADD COLUMN credit_request_id      uuid REFERENCES app.ops_requests (id),
  ADD COLUMN credit_minor           bigint CHECK (credit_minor > 0),
  ADD COLUMN credit_transaction_id  uuid,
  ADD CONSTRAINT disputes_resolution CHECK (
    (status = 'RESOLVED') = (resolution IS NOT NULL)
    AND (status IN ('RESOLVED', 'REJECTED')) = (decided_at IS NOT NULL)
    AND (resolution = 'CREDITED') = (credit_request_id IS NOT NULL AND credit_minor IS NOT NULL
                                     AND credit_transaction_id IS NOT NULL));

CREATE OR REPLACE FUNCTION app.trg_dispute_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_fixed text[] := ARRAY['status', 'updated_at', 'assigned_to', 'resolution', 'decided_at',
                          'credit_request_id', 'credit_minor', 'credit_transaction_id'];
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
    IF NEW.credit_minor > coalesce(OLD.amount_minor, (SELECT principal_minor FROM app.cash_operations
                                                       WHERE id = OLD.cash_operation_id)) THEN
      RAISE EXCEPTION 'CREDIT_TOO_HIGH: at most the amount in dispute' USING ERRCODE = 'AP017';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

-- ---------------------------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------------------------
REVOKE ALL ON app.ops_reviews FROM PUBLIC;
GRANT SELECT, INSERT ON app.ops_reviews TO aurelius_app;
GRANT UPDATE (status, updated_at, assigned_to, resolution, decided_at, credit_request_id, credit_minor,
  credit_transaction_id) ON app.disputes TO aurelius_app;
REVOKE ALL ON FUNCTION app.trg_ops_review_check(), app.trg_recovery_case_guard(),
  app.trg_kyc_decision_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ops_review_role(text), app.ops_request_initiator_role(text),
  app.staff_own_account(uuid, uuid), app.ops_request_approved(uuid, text, uuid),
  app.ops_review_exists(text, uuid, text) TO aurelius_app;
