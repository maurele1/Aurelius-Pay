-- Phase 6, part 1: agents, liquidity, tills and cash deposits (spec ch. 4, 11, 15, 17, 18; ADR-0008).
--   1. Sessions and device links know a third audience: the agent app (apps/agent-mobile).
--   2. An agent is a verified organization with a SIMULATED agent licence and an electronic float
--      (an AGENT_LIABILITY ledger account). Its points are its locations offering the CASH service.
--   3. Tills: one cash session per operator at a point, with counts and variances. A count is a
--      declaration, never a bank proof: it posts nothing to the ledger.
--   4. Liquidity requests: the float is credited only on a verified (SIMULATED) bank settlement,
--      approved by a second person above a threshold (TC-C06).
--   5. Cash deposits: the operator's own PIN and passkey, no customer PIN (TC-C07); the agent float is
--      debited and the customer credited in one ledger transaction (spec ch. 15, example B). No credit
--      without float (TC-C01), one deposit per quote (TC-C08).

-- ---------------------------------------------------------------------------------------------
-- 1. Audience
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.sessions DROP CONSTRAINT sessions_audience_check;
ALTER TABLE app.sessions ADD CONSTRAINT sessions_audience_check
  CHECK (audience IN ('CUSTOMER', 'BUSINESS', 'AGENT'));
ALTER TABLE app.device_links DROP CONSTRAINT device_links_audience_check;
ALTER TABLE app.device_links ADD CONSTRAINT device_links_audience_check
  CHECK (audience IN ('BUSINESS', 'AGENT'));

-- Locations may offer cash services; the operation type of a deposit is priced like the others.
ALTER TABLE app.merchant_locations DROP CONSTRAINT merchant_locations_services_check;
ALTER TABLE app.merchant_locations ADD CONSTRAINT merchant_locations_services_check
  CHECK (cardinality(services) >= 1 AND services <@ ARRAY['SALES', 'INVOICES', 'CASH']::text[]);
ALTER TABLE app.fee_rules DROP CONSTRAINT fee_rules_operation_type_check;
ALTER TABLE app.fee_rules ADD CONSTRAINT fee_rules_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT', 'REFUND',
                            'CASH_DEPOSIT'));
ALTER TABLE app.tax_rules DROP CONSTRAINT tax_rules_operation_type_check;
ALTER TABLE app.tax_rules ADD CONSTRAINT tax_rules_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT', 'REFUND',
                            'CASH_DEPOSIT'));

-- ---------------------------------------------------------------------------------------------
-- 2. Agents and agent points
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.agent_profiles (
  organization_id         uuid        PRIMARY KEY REFERENCES app.organizations (id),
  status                  text        NOT NULL CHECK (status IN ('ACTIVE', 'SUSPENDED', 'REVOKED')),
  -- The licence was granted by the SIMULATED connector (no regulated partner yet, spec ch. 11).
  licence_simulation      boolean     NOT NULL,
  licence_reference       text        NOT NULL UNIQUE CHECK (length(licence_reference) BETWEEN 3 AND 64),
  -- The agent's electronic float: what it may credit to customers on deposits.
  float_ledger_account_id uuid        NOT NULL UNIQUE REFERENCES ledger.ledger_accounts (id),
  activated_by_user_id    uuid        NOT NULL REFERENCES app.users (id),
  activated_at            timestamptz NOT NULL DEFAULT now(),
  suspended_at            timestamptz,
  CHECK ((status = 'ACTIVE') = (suspended_at IS NULL))
);

-- The float is an agent liability account, never anything else.
CREATE FUNCTION app.trg_agent_profile_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.organization_id <> OLD.organization_id
     OR NEW.float_ledger_account_id <> OLD.float_ledger_account_id
     OR NEW.licence_reference <> OLD.licence_reference) THEN
    RAISE EXCEPTION 'AGENT_IMMUTABLE: the float and licence of an agent never change'
      USING ERRCODE = 'AP014';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ledger.ledger_accounts
                  WHERE id = NEW.float_ledger_account_id AND family = 'AGENT_LIABILITY') THEN
    RAISE EXCEPTION 'AGENT_MISMATCH: the float is an AGENT_LIABILITY account' USING ERRCODE = 'AP014';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER agent_profiles_check BEFORE INSERT OR UPDATE ON app.agent_profiles
  FOR EACH ROW EXECUTE FUNCTION app.trg_agent_profile_check();

CREATE TABLE app.agent_points (
  location_id      uuid        PRIMARY KEY,
  organization_id  uuid        NOT NULL REFERENCES app.agent_profiles (organization_id),
  status           text        NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED', 'CLOSED')),
  opening_hours    text        CHECK (opening_hours IS NULL OR length(opening_hours) BETWEEN 3 AND 120),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (location_id, organization_id) REFERENCES app.merchant_locations (id, organization_id)
);
CREATE INDEX agent_points_org_idx ON app.agent_points (organization_id);

CREATE FUNCTION app.trg_agent_point_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app.merchant_locations
                  WHERE id = NEW.location_id AND 'CASH' = ANY (services)) THEN
    RAISE EXCEPTION 'AGENT_MISMATCH: an agent point is a location offering CASH' USING ERRCODE = 'AP014';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.organization_id <> OLD.organization_id THEN
    RAISE EXCEPTION 'AGENT_IMMUTABLE: a point never changes agent' USING ERRCODE = 'AP014';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER agent_points_check BEFORE INSERT OR UPDATE ON app.agent_points
  FOR EACH ROW EXECUTE FUNCTION app.trg_agent_point_check();

-- ---------------------------------------------------------------------------------------------
-- 3. Tills: a cash session of one operator at one point (spec ch. 17 AgentTill).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.agent_tills (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id    uuid        NOT NULL REFERENCES app.agent_profiles (organization_id),
  location_id        uuid        NOT NULL REFERENCES app.agent_points (location_id),
  operator_user_id   uuid        NOT NULL REFERENCES app.users (id),
  currency           char(3)     NOT NULL REFERENCES ledger.currencies (code),
  status             text        NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
  opened_at          timestamptz NOT NULL DEFAULT now(),
  closed_at          timestamptz,
  CHECK ((status = 'CLOSED') = (closed_at IS NOT NULL))
);
-- One open till per operator: every cash operation of an operator is serialized on it.
CREATE UNIQUE INDEX agent_tills_one_open_idx ON app.agent_tills (operator_user_id) WHERE status = 'OPEN';
CREATE INDEX agent_tills_location_idx ON app.agent_tills (location_id, opened_at DESC);

CREATE FUNCTION app.trg_agent_till_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM app.agent_points WHERE location_id = NEW.location_id
                      AND organization_id = NEW.organization_id) THEN
      RAISE EXCEPTION 'AGENT_MISMATCH: the till belongs to a point of this agent' USING ERRCODE = 'AP014';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - 'status' - 'closed_at') <> (to_jsonb(OLD) - 'status' - 'closed_at')
     OR OLD.status = 'CLOSED' THEN
    RAISE EXCEPTION 'TILL_IMMUTABLE: a till only closes, once' USING ERRCODE = 'AP014';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER agent_tills_guard BEFORE INSERT OR UPDATE ON app.agent_tills
  FOR EACH ROW EXECUTE FUNCTION app.trg_agent_till_guard();

-- What the operator counted, against what the server expected. Never posted to the ledger.
CREATE TABLE app.agent_till_counts (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  till_id            uuid        NOT NULL REFERENCES app.agent_tills (id),
  kind               text        NOT NULL CHECK (kind IN ('OPENING', 'INTERIM', 'CLOSING')),
  counted_minor      bigint      NOT NULL CHECK (counted_minor >= 0),
  expected_minor     bigint      NOT NULL CHECK (expected_minor >= 0),
  variance_minor     bigint      NOT NULL,
  counted_by         uuid        NOT NULL REFERENCES app.users (id),
  requires_review    boolean     NOT NULL,
  reviewed_by        uuid        REFERENCES app.users (id),
  reviewed_at        timestamptz,
  review_note        text        CHECK (review_note IS NULL OR length(review_note) BETWEEN 3 AND 200),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (variance_minor = counted_minor - expected_minor),
  CHECK ((reviewed_by IS NULL) = (reviewed_at IS NULL)),
  CHECK (reviewed_by IS NULL OR requires_review),
  -- Two-person rule: who counted never reviews their own variance.
  CHECK (reviewed_by IS NULL OR reviewed_by <> counted_by)
);
CREATE UNIQUE INDEX agent_till_counts_one_opening_idx ON app.agent_till_counts (till_id)
  WHERE kind = 'OPENING';
CREATE UNIQUE INDEX agent_till_counts_one_closing_idx ON app.agent_till_counts (till_id)
  WHERE kind = 'CLOSING';
CREATE INDEX agent_till_counts_till_idx ON app.agent_till_counts (till_id, created_at);

CREATE FUNCTION app.trg_till_count_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF (to_jsonb(NEW) - 'reviewed_by' - 'reviewed_at' - 'review_note')
     <> (to_jsonb(OLD) - 'reviewed_by' - 'reviewed_at' - 'review_note')
     OR OLD.reviewed_by IS NOT NULL THEN
    RAISE EXCEPTION 'COUNT_IMMUTABLE: a count is only reviewed, once' USING ERRCODE = 'AP014';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER agent_till_counts_guard BEFORE UPDATE ON app.agent_till_counts
  FOR EACH ROW EXECUTE FUNCTION app.trg_till_count_guard();

-- ---------------------------------------------------------------------------------------------
-- 4. Liquidity requests (spec ch. 17 LiquidityRequest): electronic float bought by bank transfer.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.liquidity_requests (
  id                       uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id          uuid        NOT NULL REFERENCES app.agent_profiles (organization_id),
  location_id              uuid        REFERENCES app.agent_points (location_id),
  kind                     text        NOT NULL CHECK (kind IN ('ELECTRONIC')),
  currency                 char(3)     NOT NULL REFERENCES ledger.currencies (code),
  amount_minor             bigint      NOT NULL CHECK (amount_minor > 0),
  -- The reference the agent writes on its bank transfer; the settlement must quote it.
  transfer_reference       text        NOT NULL UNIQUE CHECK (transfer_reference ~ '^LQ-[0-9A-Z]{10}$'),
  requested_by             uuid        NOT NULL REFERENCES app.users (id),
  requires_second_approver boolean     NOT NULL,
  status                   text        NOT NULL CHECK (status IN (
                             'AWAITING_APPROVAL', 'AWAITING_SETTLEMENT', 'SETTLED', 'CANCELLED')),
  approved_by              uuid        REFERENCES app.users (id),
  approved_at              timestamptz,
  settlement_reference     text        UNIQUE CHECK (settlement_reference IS NULL
                                         OR length(settlement_reference) BETWEEN 3 AND 64),
  settlement_simulation    boolean,
  journal_transaction_id   uuid        UNIQUE REFERENCES ledger.journal_transactions (id),
  settled_at               timestamptz,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  CHECK ((approved_by IS NULL) = (approved_at IS NULL)),
  CHECK (NOT requires_second_approver OR approved_by IS NULL OR approved_by <> requested_by),
  CHECK (status <> 'AWAITING_APPROVAL' OR requires_second_approver),
  -- Never credited before a confirmed settlement (TC-C06), nor without the required approval.
  CHECK ((status = 'SETTLED') = (journal_transaction_id IS NOT NULL)),
  CHECK ((status = 'SETTLED') = (settlement_reference IS NOT NULL)),
  CHECK ((status = 'SETTLED') = (settled_at IS NOT NULL)),
  CHECK (status <> 'SETTLED' OR NOT requires_second_approver OR approved_by IS NOT NULL)
);
CREATE INDEX liquidity_requests_org_idx ON app.liquidity_requests (organization_id, created_at DESC);

CREATE FUNCTION app.trg_liquidity_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF (to_jsonb(NEW) - 'status' - 'approved_by' - 'approved_at' - 'settlement_reference'
        - 'settlement_simulation' - 'journal_transaction_id' - 'settled_at' - 'updated_at')
     <> (to_jsonb(OLD) - 'status' - 'approved_by' - 'approved_at' - 'settlement_reference'
        - 'settlement_simulation' - 'journal_transaction_id' - 'settled_at' - 'updated_at') THEN
    RAISE EXCEPTION 'REQUEST_IMMUTABLE: amount and parties never change' USING ERRCODE = 'AP014';
  END IF;
  IF OLD.status IN ('SETTLED', 'CANCELLED') THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: % is final', OLD.status USING ERRCODE = 'AP014';
  END IF;
  IF OLD.approved_by IS NOT NULL AND NEW.approved_by IS DISTINCT FROM OLD.approved_by THEN
    RAISE EXCEPTION 'REQUEST_IMMUTABLE: an approval never changes' USING ERRCODE = 'AP014';
  END IF;
  IF NEW.status = 'SETTLED' AND OLD.status <> 'AWAITING_SETTLEMENT' THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: % -> SETTLED', OLD.status USING ERRCODE = 'AP014';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER liquidity_requests_guard BEFORE UPDATE ON app.liquidity_requests
  FOR EACH ROW EXECUTE FUNCTION app.trg_liquidity_guard();

-- Every settlement notice received, matched or not: the bank's word is kept as it came.
CREATE TABLE app.bank_settlement_notices (
  id                     uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  settlement_reference   text        NOT NULL UNIQUE,
  transfer_reference     text        NOT NULL,
  currency               char(3)     NOT NULL,
  amount_minor           bigint      NOT NULL CHECK (amount_minor > 0),
  simulation             boolean     NOT NULL,
  outcome                text        NOT NULL CHECK (outcome IN ('CREDITED', 'UNMATCHED', 'MISMATCH')),
  liquidity_request_id   uuid        REFERENCES app.liquidity_requests (id),
  received_at            timestamptz NOT NULL DEFAULT now(),
  CHECK ((outcome = 'CREDITED') = (liquidity_request_id IS NOT NULL))
);
CREATE TRIGGER bank_settlement_notices_append_only BEFORE UPDATE OR DELETE ON app.bank_settlement_notices
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

-- ---------------------------------------------------------------------------------------------
-- 5. Cash deposits
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.cash_deposit_quotes (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id         uuid        NOT NULL REFERENCES app.agent_profiles (organization_id),
  location_id             uuid        NOT NULL REFERENCES app.agent_points (location_id),
  till_id                 uuid        NOT NULL REFERENCES app.agent_tills (id),
  operator_user_id        uuid        NOT NULL REFERENCES app.users (id),
  float_ledger_account_id uuid        NOT NULL REFERENCES ledger.ledger_accounts (id),
  customer_account_id     uuid        NOT NULL REFERENCES app.payment_accounts (id),
  currency                char(3)     NOT NULL REFERENCES ledger.currencies (code),
  principal_minor         bigint      NOT NULL CHECK (principal_minor > 0),
  fee_minor               bigint      NOT NULL CHECK (fee_minor >= 0),
  tax_total_minor         bigint      NOT NULL CHECK (tax_total_minor >= 0),
  -- Cash the customer hands over, and what the customer's account receives.
  cash_in_minor           bigint      NOT NULL,
  recipient_credit_minor  bigint      NOT NULL CHECK (recipient_credit_minor > 0),
  fee_rule_id             uuid        NOT NULL REFERENCES app.fee_rules (id),
  taxes                   jsonb       NOT NULL,
  commission_rule_id      uuid        NOT NULL,
  commission_minor        bigint      NOT NULL CHECK (commission_minor >= 0),
  placeholder_pricing     boolean     NOT NULL,
  quote_hash              text        NOT NULL CHECK (quote_hash ~ '^[0-9a-f]{64}$'),
  expires_at              timestamptz NOT NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  CHECK (cash_in_minor = principal_minor + fee_minor + tax_total_minor),
  CHECK (recipient_credit_minor = principal_minor),
  CHECK (jsonb_typeof(taxes) = 'array')
);
CREATE INDEX cash_deposit_quotes_operator_idx ON app.cash_deposit_quotes (operator_user_id, created_at);
CREATE TRIGGER cash_deposit_quotes_append_only BEFORE UPDATE OR DELETE ON app.cash_deposit_quotes
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

-- The quote is made at an open till of its operator, from this agent's float, to a customer.
CREATE FUNCTION app.trg_cash_deposit_quote_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app.agent_tills t
                   JOIN app.agent_profiles p ON p.organization_id = t.organization_id
                  WHERE t.id = NEW.till_id AND t.status = 'OPEN'
                    AND t.operator_user_id = NEW.operator_user_id
                    AND t.location_id = NEW.location_id AND t.organization_id = NEW.organization_id
                    AND t.currency = NEW.currency
                    AND p.float_ledger_account_id = NEW.float_ledger_account_id) THEN
    RAISE EXCEPTION 'CASH_MISMATCH: a deposit is quoted at an open till of its operator'
      USING ERRCODE = 'AP014';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM app.payment_accounts
                  WHERE id = NEW.customer_account_id AND user_id IS NOT NULL
                    AND currency = NEW.currency) THEN
    RAISE EXCEPTION 'CASH_MISMATCH: a deposit credits a person''s account' USING ERRCODE = 'AP014';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER cash_deposit_quotes_check BEFORE INSERT ON app.cash_deposit_quotes
  FOR EACH ROW EXECUTE FUNCTION app.trg_cash_deposit_quote_check();

-- Cash operations (spec ch. 17 CashOperation). The states are those of spec ch. 11; a deposit is
-- created COMPLETED in the transaction that posts it, or not at all. Withdrawals arrive in PR 11.
CREATE TABLE app.cash_operations (
  id                       uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                     text        NOT NULL CHECK (kind IN ('DEPOSIT')),
  deposit_quote_id         uuid        NOT NULL UNIQUE REFERENCES app.cash_deposit_quotes (id),
  organization_id          uuid        NOT NULL REFERENCES app.agent_profiles (organization_id),
  location_id              uuid        NOT NULL REFERENCES app.agent_points (location_id),
  till_id                  uuid        NOT NULL REFERENCES app.agent_tills (id),
  operator_user_id         uuid        NOT NULL REFERENCES app.users (id),
  customer_account_id      uuid        NOT NULL REFERENCES app.payment_accounts (id),
  currency                 char(3)     NOT NULL,
  principal_minor          bigint      NOT NULL CHECK (principal_minor > 0),
  fee_minor                bigint      NOT NULL CHECK (fee_minor >= 0),
  tax_total_minor          bigint      NOT NULL CHECK (tax_total_minor >= 0),
  cash_in_minor            bigint      NOT NULL,
  commission_minor         bigint      NOT NULL CHECK (commission_minor >= 0),
  status                   text        NOT NULL CHECK (status IN (
                             'CREATED', 'AUTHORIZED', 'FUNDS_RESERVED', 'ACCEPTED',
                             'DELIVERY_IN_PROGRESS', 'DELIVERY_DECLARED', 'COMPLETED', 'DISPUTED',
                             'EXPIRED', 'CANCELLED', 'FAILED')),
  journal_transaction_id   uuid        UNIQUE REFERENCES ledger.journal_transactions (id),
  commission_transaction_id uuid       UNIQUE REFERENCES ledger.journal_transactions (id),
  receipt_number           text        NOT NULL UNIQUE CHECK (receipt_number ~ '^DP-[0-9A-Z]{10}$'),
  completed_at             timestamptz,
  created_at               timestamptz NOT NULL DEFAULT now(),
  CHECK (cash_in_minor = principal_minor + fee_minor + tax_total_minor),
  CHECK ((status = 'COMPLETED') = (journal_transaction_id IS NOT NULL)),
  CHECK ((status = 'COMPLETED') = (completed_at IS NOT NULL)),
  CHECK (commission_minor = 0 OR status <> 'COMPLETED' OR commission_transaction_id IS NOT NULL),
  CHECK (kind <> 'DEPOSIT' OR status = 'COMPLETED')
);
CREATE INDEX cash_operations_till_idx ON app.cash_operations (till_id, created_at);
CREATE INDEX cash_operations_location_idx ON app.cash_operations (location_id, created_at);
CREATE INDEX cash_operations_customer_idx ON app.cash_operations (customer_account_id, completed_at)
  WHERE status = 'COMPLETED';

CREATE FUNCTION app.trg_cash_operation_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_q record;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'OPERATION_IMMUTABLE: a completed deposit never changes' USING ERRCODE = 'AP014';
  END IF;
  SELECT * INTO v_q FROM app.cash_deposit_quotes WHERE id = NEW.deposit_quote_id;
  IF v_q.organization_id <> NEW.organization_id OR v_q.location_id <> NEW.location_id
     OR v_q.till_id <> NEW.till_id OR v_q.operator_user_id <> NEW.operator_user_id
     OR v_q.customer_account_id <> NEW.customer_account_id OR v_q.currency <> NEW.currency
     OR v_q.principal_minor <> NEW.principal_minor OR v_q.fee_minor <> NEW.fee_minor
     OR v_q.tax_total_minor <> NEW.tax_total_minor OR v_q.cash_in_minor <> NEW.cash_in_minor
     OR v_q.commission_minor <> NEW.commission_minor THEN
    RAISE EXCEPTION 'CASH_MISMATCH: the operation must copy its quote' USING ERRCODE = 'AP014';
  END IF;
  -- Still at an open till of an active point of an active agent, when it is posted.
  IF NOT EXISTS (SELECT 1 FROM app.agent_tills t
                   JOIN app.agent_points pt ON pt.location_id = t.location_id
                   JOIN app.agent_profiles p ON p.organization_id = t.organization_id
                  WHERE t.id = NEW.till_id AND t.status = 'OPEN'
                    AND pt.status = 'ACTIVE' AND p.status = 'ACTIVE') THEN
    RAISE EXCEPTION 'AGENT_UNAVAILABLE: the till, point or agent is not active' USING ERRCODE = 'AP014';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER cash_operations_guard BEFORE INSERT OR UPDATE ON app.cash_operations
  FOR EACH ROW EXECUTE FUNCTION app.trg_cash_operation_guard();

-- Single-use proofs: the operator's own PIN, then the passkey of the operator's agent session,
-- over a challenge bound to the quote.
CREATE TABLE app.cash_proofs (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  deposit_quote_id   uuid        NOT NULL REFERENCES app.cash_deposit_quotes (id),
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
CREATE INDEX cash_proofs_quote_idx ON app.cash_proofs (deposit_quote_id);

-- ---------------------------------------------------------------------------------------------
-- 6. Agent commissions (spec ch. 11 "barème versionné"; DEC-08 open). Same approval rules as fees.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.agent_commission_rules (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_code       text        NOT NULL CHECK (rule_code ~ '^[A-Z0-9_]{3,64}$'),
  version         integer     NOT NULL CHECK (version >= 1),
  operation_type  text        NOT NULL CHECK (operation_type IN ('CASH_DEPOSIT')),
  country         char(2)     NOT NULL,
  currency        char(3)     NOT NULL REFERENCES ledger.currencies (code),
  fixed_minor     bigint      NOT NULL DEFAULT 0 CHECK (fixed_minor >= 0),
  rate_bp         integer     NOT NULL DEFAULT 0 CHECK (rate_bp BETWEEN 0 AND 10000),
  cap_minor       bigint      CHECK (cap_minor IS NULL OR cap_minor >= 0),
  rounding        text        NOT NULL CHECK (rounding IN ('DOWN', 'UP', 'HALF_UP')),
  effective_from  timestamptz NOT NULL,
  effective_to    timestamptz,
  placeholder     boolean     NOT NULL,
  justification   text        NOT NULL CHECK (length(justification) BETWEEN 10 AND 500),
  prepared_by     text        NOT NULL,
  approved_by     text,
  approved_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (rule_code, version),
  CHECK (effective_to IS NULL OR effective_to > effective_from),
  CHECK ((approved_by IS NULL) = (approved_at IS NULL)),
  CHECK (approved_by IS NULL OR approved_by <> prepared_by)
);
ALTER TABLE app.cash_deposit_quotes ADD CONSTRAINT cash_deposit_quotes_commission_rule_fk
  FOREIGN KEY (commission_rule_id) REFERENCES app.agent_commission_rules (id);
CREATE TRIGGER agent_commission_rules_append_only BEFORE UPDATE OR DELETE ON app.agent_commission_rules
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

-- ---------------------------------------------------------------------------------------------
-- Privileges (no DELETE; nothing here is ever removed).
-- ---------------------------------------------------------------------------------------------
REVOKE ALL ON app.agent_profiles, app.agent_points, app.agent_tills, app.agent_till_counts,
  app.liquidity_requests, app.bank_settlement_notices, app.cash_deposit_quotes, app.cash_operations,
  app.cash_proofs, app.agent_commission_rules FROM PUBLIC;
REVOKE ALL ON FUNCTION app.trg_agent_profile_check(), app.trg_agent_point_check(),
  app.trg_agent_till_guard(), app.trg_till_count_guard(), app.trg_liquidity_guard(),
  app.trg_cash_deposit_quote_check(), app.trg_cash_operation_guard() FROM PUBLIC;
GRANT SELECT ON app.agent_commission_rules TO aurelius_app;
GRANT SELECT, INSERT ON app.bank_settlement_notices, app.cash_deposit_quotes, app.cash_operations
  TO aurelius_app;
GRANT SELECT, INSERT, UPDATE ON app.agent_profiles, app.agent_points, app.agent_tills,
  app.agent_till_counts, app.liquidity_requests, app.cash_proofs TO aurelius_app;
