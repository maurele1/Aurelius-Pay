-- Phase 8 part 3 (ADR-0015): the finance side of operations.
--   1. Fee and tax rules are created and ended only by an approved two-person request
--      (FINANCE prepares; another FINANCE member approves a fee, COMPLIANCE approves a tax).
--   2. A daily ledger check (00:30 Douala time) records each discrepancy as a reconciliation item
--      with an owner and a due date. Nothing is corrected automatically.
--   3. A reconciliation item is resolved only by an approved two-person request: an adjustment
--      (through the Suspense or Losses and returns accounts, never a negative customer balance) or
--      a closing without money. The database refuses any entry on those accounts that no approved
--      request explains.

-- ---------------------------------------------------------------------------------------------
-- 1. New kinds of two-person request.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.ops_requests DROP CONSTRAINT ops_requests_kind_check;
ALTER TABLE app.ops_requests ADD CONSTRAINT ops_requests_kind_check CHECK (kind IN (
  'STAFF_ENROLLMENT', 'ROLE_GRANT', 'ROLE_REVOKE', 'STAFF_SUSPEND', 'RECOVERY_APPROVAL', 'DISPUTE_CREDIT',
  'FEE_RULE_CHANGE', 'TAX_RULE_CHANGE', 'ADJUSTMENT', 'RECONCILIATION_CLOSE'));
ALTER TABLE app.ops_requests DROP CONSTRAINT ops_requests_case;
ALTER TABLE app.ops_requests ADD CONSTRAINT ops_requests_case CHECK (CASE
  WHEN kind IN ('RECOVERY_APPROVAL', 'DISPUTE_CREDIT') THEN case_id IS NOT NULL AND customer_user_id IS NOT NULL
  WHEN kind IN ('ADJUSTMENT', 'RECONCILIATION_CLOSE') THEN case_id IS NOT NULL
  ELSE case_id IS NULL AND customer_user_id IS NULL
END);
-- A reconciliation item has at most one pending resolution and is resolved once.
CREATE UNIQUE INDEX ops_requests_one_pending_resolution ON app.ops_requests (case_id)
  WHERE status = 'PENDING' AND kind IN ('ADJUSTMENT', 'RECONCILIATION_CLOSE');
CREATE UNIQUE INDEX ops_requests_one_resolution ON app.ops_requests (case_id)
  WHERE status = 'APPROVED' AND kind IN ('ADJUSTMENT', 'RECONCILIATION_CLOSE');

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
  END
$$;

CREATE OR REPLACE FUNCTION app.ops_request_initiator_role(p_kind text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_kind
    WHEN 'RECOVERY_APPROVAL' THEN 'SUPPORT'
    WHEN 'DISPUTE_CREDIT' THEN 'SUPPORT'
    WHEN 'TAX_RULE_CHANGE' THEN 'FINANCE'
    ELSE app.ops_request_role(p_kind)
  END
$$;

-- ---------------------------------------------------------------------------------------------
-- 2. Pricing rules from the portal. The application role may add a version or end one only as
--    the effect of an approved request, with exactly what was approved. Migrations and seeds
--    (the schema owner) keep working as before.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.fee_rules ADD COLUMN request_id uuid REFERENCES app.ops_requests (id);
ALTER TABLE app.tax_rules ADD COLUMN request_id uuid REFERENCES app.ops_requests (id);

/** The approved request behind a pricing change, or NULL. */
CREATE FUNCTION app.pricing_request(p_id uuid, p_kind text) RETURNS app.ops_requests
LANGUAGE sql STABLE AS $$
  SELECT * FROM app.ops_requests WHERE id = p_id AND kind = p_kind AND status = 'APPROVED'
$$;

CREATE FUNCTION app.trg_pricing_rule_request_check() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_kind text := CASE TG_TABLE_NAME WHEN 'fee_rules' THEN 'FEE_RULE_CHANGE' ELSE 'TAX_RULE_CHANGE' END;
  v_req app.ops_requests;
  v_rule jsonb;
  v_new jsonb := to_jsonb(NEW);
  v_key text;
BEGIN
  IF current_user <> 'aurelius_app' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    v_req := app.pricing_request(NEW.request_id, v_kind);
    IF v_req.id IS NULL OR v_req.payload->>'action' <> 'NEW_VERSION' THEN
      RAISE EXCEPTION 'APPROVAL_REQUIRED: a pricing rule needs an approved request' USING ERRCODE = 'AP017';
    END IF;
    v_rule := v_req.payload->'rule';
    FOR v_key IN SELECT jsonb_object_keys(v_rule) LOOP
      IF v_key = 'effective_from' THEN
        CONTINUE;
      END IF;
      IF (v_new->>v_key) IS DISTINCT FROM (v_rule->>v_key) THEN
        RAISE EXCEPTION 'APPROVAL_REQUIRED: % differs from the approved rule', v_key USING ERRCODE = 'AP017';
      END IF;
    END LOOP;
    IF NEW.effective_from <> (v_rule->>'effective_from')::timestamptz OR NEW.effective_to IS NOT NULL
       OR NEW.prepared_by <> v_req.initiated_by::text OR NEW.approved_by IS DISTINCT FROM v_req.decided_by::text THEN
      RAISE EXCEPTION 'APPROVAL_REQUIRED: the rule is not the approved one' USING ERRCODE = 'AP017';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE: only an end date, set by an approved request that names this rule and this date.
  IF NEW.effective_to IS DISTINCT FROM OLD.effective_to THEN
    IF NOT EXISTS (
      SELECT 1 FROM app.ops_requests r
       WHERE r.kind = v_kind AND r.status = 'APPROVED' AND r.payload->>'ends_rule_id' = OLD.id::text
         AND (r.payload->>'ends_at')::timestamptz = NEW.effective_to) THEN
      RAISE EXCEPTION 'APPROVAL_REQUIRED: ending a pricing rule needs an approved request' USING ERRCODE = 'AP017';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER fee_rules_request_check BEFORE INSERT OR UPDATE ON app.fee_rules
  FOR EACH ROW EXECUTE FUNCTION app.trg_pricing_rule_request_check();
CREATE TRIGGER tax_rules_request_check BEFORE INSERT OR UPDATE ON app.tax_rules
  FOR EACH ROW EXECUTE FUNCTION app.trg_pricing_rule_request_check();

-- ---------------------------------------------------------------------------------------------
-- 3. Reconciliation items (spec ch. 15 "Rapprochement et couverture"): a discrepancy opens a case
--    with an owner and a due date; it is never erased by an automatic adjustment.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.ledger_check_runs (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- The Douala business day the check covers (the day that just ended at 00:00).
  business_date  date        NOT NULL UNIQUE,
  status         text        NOT NULL CHECK (status IN ('PASSED', 'FAILED')),
  findings       integer     NOT NULL CHECK (findings >= 0),
  started_at     timestamptz NOT NULL,
  finished_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((status = 'PASSED') = (findings = 0))
);
CREATE TRIGGER ledger_check_runs_append_only BEFORE UPDATE OR DELETE ON app.ledger_check_runs
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

CREATE TABLE app.reconciliation_items (
  id                     uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  reference              text        NOT NULL UNIQUE CHECK (reference ~ '^RC-[0-9A-Z]{10}$'),
  source                 text        NOT NULL CHECK (source IN ('DAILY_CHECK', 'FINANCE')),
  kind                   text        NOT NULL CHECK (kind IN (
                           'PROJECTION_MISMATCH', 'HOLD_MISMATCH', 'UNBALANCED_TRANSACTION',
                           'NEGATIVE_BALANCE', 'TRIAL_BALANCE', 'SETTLEMENT_MISMATCH')),
  -- Same discrepancy, same open item: the next day's check does not open a second one.
  fingerprint            text        NOT NULL CHECK (length(fingerprint) BETWEEN 1 AND 200),
  check_run_id           uuid        REFERENCES app.ledger_check_runs (id),
  currency               char(3)     NOT NULL REFERENCES ledger.currencies (code),
  -- The difference found (expected minus recorded); signed, never a balance.
  difference_minor       bigint      NOT NULL,
  ledger_account_id      uuid        REFERENCES ledger.ledger_accounts (id),
  description            text        NOT NULL CHECK (length(description) BETWEEN 3 AND 500),
  details                jsonb       NOT NULL DEFAULT '{}',
  owner_role             text        NOT NULL DEFAULT 'FINANCE' CHECK (owner_role = 'FINANCE'),
  opened_by              uuid        REFERENCES app.staff_members (user_id),
  status                 text        NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'UNDER_REVIEW', 'RESOLVED')),
  assigned_to            uuid        REFERENCES app.staff_members (user_id),
  due_at                 timestamptz NOT NULL,
  resolution             text        CHECK (resolution IN ('ADJUSTED', 'CLOSED_NO_ADJUSTMENT')),
  resolution_request_id  uuid        REFERENCES app.ops_requests (id),
  adjustment_transaction_id uuid,
  resolved_at            timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CHECK ((source = 'DAILY_CHECK') = (check_run_id IS NOT NULL)),
  CHECK ((source = 'FINANCE') = (opened_by IS NOT NULL)),
  CHECK ((status = 'RESOLVED') = (resolution IS NOT NULL AND resolution_request_id IS NOT NULL
                                  AND resolved_at IS NOT NULL)),
  CHECK ((resolution = 'ADJUSTED') = (adjustment_transaction_id IS NOT NULL)),
  CHECK (status = 'OPEN' OR assigned_to IS NOT NULL)
);
CREATE UNIQUE INDEX reconciliation_items_one_open ON app.reconciliation_items (fingerprint)
  WHERE status <> 'RESOLVED';
CREATE INDEX reconciliation_items_status_idx ON app.reconciliation_items (status, created_at);

-- One-person steps on an item (taking it, notes) are queue reviews, like a dispute.
ALTER TABLE app.ops_reviews DROP CONSTRAINT ops_reviews_case_type_check;
ALTER TABLE app.ops_reviews ADD CONSTRAINT ops_reviews_case_type_check
  CHECK (case_type IN ('RISK_REVIEW', 'KYC', 'KYB', 'RECOVERY', 'DISPUTE', 'RECONCILIATION'));
ALTER TABLE app.ops_reviews DROP CONSTRAINT ops_reviews_check;
ALTER TABLE app.ops_reviews ADD CONSTRAINT ops_reviews_check CHECK (CASE case_type
  WHEN 'RISK_REVIEW' THEN decision IN ('CAPTURE', 'RELEASE')
  WHEN 'KYC' THEN decision IN ('APPROVE', 'REJECT')
  WHEN 'KYB' THEN decision IN ('APPROVE', 'REJECT')
  WHEN 'RECOVERY' THEN decision = 'REJECT'
  WHEN 'DISPUTE' THEN decision IN ('TAKE', 'NOTE', 'REJECT', 'CLOSE_NO_CREDIT')
  WHEN 'RECONCILIATION' THEN decision IN ('TAKE', 'NOTE')
END);
ALTER TABLE app.ops_reviews DROP CONSTRAINT ops_reviews_check1;
ALTER TABLE app.ops_reviews ADD CONSTRAINT ops_reviews_customer
  CHECK (case_type IN ('RECOVERY', 'RECONCILIATION') OR customer_user_id IS NOT NULL);

CREATE OR REPLACE FUNCTION app.ops_review_role(p_case_type text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_case_type
    WHEN 'RISK_REVIEW' THEN 'FRAUD'
    WHEN 'KYC' THEN 'COMPLIANCE'
    WHEN 'KYB' THEN 'COMPLIANCE'
    WHEN 'RECOVERY' THEN 'SUPPORT'
    WHEN 'DISPUTE' THEN 'SUPPORT'
    WHEN 'RECONCILIATION' THEN 'FINANCE'
  END
$$;

CREATE FUNCTION app.trg_reconciliation_item_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_open jsonb := '["status", "assigned_to", "resolution", "resolution_request_id",
                    "adjustment_transaction_id", "resolved_at", "updated_at"]';
  v_req app.ops_requests;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'RECONCILIATION_IMMUTABLE: an item is never deleted' USING ERRCODE = 'AP017';
  END IF;
  IF (to_jsonb(NEW) - ARRAY(SELECT jsonb_array_elements_text(v_open)))
     <> (to_jsonb(OLD) - ARRAY(SELECT jsonb_array_elements_text(v_open))) THEN
    RAISE EXCEPTION 'RECONCILIATION_IMMUTABLE: what was found never changes' USING ERRCODE = 'AP017';
  END IF;
  IF OLD.status = 'RESOLVED' THEN
    RAISE EXCEPTION 'RECONCILIATION_IMMUTABLE: a resolved item is final' USING ERRCODE = 'AP017';
  END IF;
  IF NEW.status = 'UNDER_REVIEW' AND OLD.status = 'OPEN'
     AND (NEW.assigned_to IS NULL OR NOT app.ops_review_exists('RECONCILIATION', OLD.id, 'TAKE')) THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: finance takes an item' USING ERRCODE = 'AP017';
  END IF;
  IF NEW.status = 'OPEN' AND OLD.status <> 'OPEN' THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: an item is not reopened' USING ERRCODE = 'AP017';
  END IF;
  IF NEW.assigned_to IS DISTINCT FROM OLD.assigned_to AND OLD.status <> 'OPEN' THEN
    RAISE EXCEPTION 'RECONCILIATION_IMMUTABLE: the owner changes only when taken' USING ERRCODE = 'AP017';
  END IF;
  IF NEW.status = 'RESOLVED' THEN
    SELECT * INTO v_req FROM app.ops_requests
     WHERE id = NEW.resolution_request_id AND case_id = OLD.id AND status = 'APPROVED'
       AND kind = CASE NEW.resolution WHEN 'ADJUSTED' THEN 'ADJUSTMENT' ELSE 'RECONCILIATION_CLOSE' END;
    IF v_req.id IS NULL OR OLD.status <> 'UNDER_REVIEW' THEN
      RAISE EXCEPTION 'APPROVAL_REQUIRED: an item is resolved by an approved request' USING ERRCODE = 'AP017';
    END IF;
    IF NEW.resolution = 'ADJUSTED' AND NOT EXISTS (
      SELECT 1 FROM ledger.journal_transactions
       WHERE id = NEW.adjustment_transaction_id AND reference = 'adjustment:' || v_req.id) THEN
      RAISE EXCEPTION 'APPROVAL_REQUIRED: the adjustment is the approved one' USING ERRCODE = 'AP017';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER reconciliation_items_guard BEFORE UPDATE OR DELETE ON app.reconciliation_items
  FOR EACH ROW EXECUTE FUNCTION app.trg_reconciliation_item_guard();

-- A finance member opens an item themselves (a partner settlement that does not match); the daily
-- check opens the others. Nobody opens one already resolved or assigned.
CREATE FUNCTION app.trg_reconciliation_item_insert() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF NEW.status <> 'OPEN' OR NEW.assigned_to IS NOT NULL THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: items start OPEN' USING ERRCODE = 'AP017';
  END IF;
  IF NEW.source = 'FINANCE' AND (NEW.kind <> 'SETTLEMENT_MISMATCH'
                                 OR NOT app.staff_has_role(NEW.opened_by, 'FINANCE')) THEN
    RAISE EXCEPTION 'ROLE_REQUIRED: FINANCE reports a settlement mismatch' USING ERRCODE = 'AP017';
  END IF;
  IF NEW.source = 'DAILY_CHECK' AND current_user = 'aurelius_app' THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: only the daily check records its findings' USING ERRCODE = 'AP017';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER reconciliation_items_insert BEFORE INSERT ON app.reconciliation_items
  FOR EACH ROW EXECUTE FUNCTION app.trg_reconciliation_item_insert();

-- ---------------------------------------------------------------------------------------------
-- 4. Entries on the Suspense and Losses and returns accounts only for an approved request.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION ledger.trg_reserved_account_entry() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ledger, pg_temp AS $$
DECLARE
  v_family ledger.account_family;
  v_reference text;
  v_id uuid;
BEGIN
  SELECT family INTO v_family FROM ledger.ledger_accounts WHERE id = NEW.account_id;
  IF v_family NOT IN ('SUSPENSE', 'LOSSES_AND_RETURNS') THEN
    RETURN NEW;
  END IF;
  SELECT reference INTO v_reference FROM ledger.journal_transactions WHERE id = NEW.transaction_id;
  IF v_reference ~ '^adjustment:[0-9a-f-]{36}$' THEN
    v_id := substr(v_reference, 12)::uuid;
    IF EXISTS (SELECT 1 FROM app.ops_requests WHERE id = v_id AND kind = 'ADJUSTMENT' AND status = 'APPROVED') THEN
      RETURN NEW;
    END IF;
  ELSIF v_reference ~ '^dispute-credit:[0-9a-f-]{36}$' AND v_family = 'LOSSES_AND_RETURNS' THEN
    v_id := substr(v_reference, 16)::uuid;
    IF EXISTS (SELECT 1 FROM app.ops_requests
                WHERE case_id = v_id AND kind = 'DISPUTE_CREDIT' AND status = 'APPROVED') THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'APPROVAL_REQUIRED: suspense and losses move only by an approved request'
    USING ERRCODE = 'AP017';
END
$$;
CREATE TRIGGER journal_entries_reserved_accounts BEFORE INSERT ON ledger.journal_entries
  FOR EACH ROW EXECUTE FUNCTION ledger.trg_reserved_account_entry();

-- ---------------------------------------------------------------------------------------------
-- 5. The daily ledger check. Runs once per business date (a second call returns the first run),
--    records each discrepancy as an item and an alert, and changes no balance.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION app.run_ledger_check(p_business_date date, p_due interval)
RETURNS app.ledger_check_runs
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, ledger, pg_temp AS $$
DECLARE
  v_run app.ledger_check_runs;
  v_started timestamptz := now();
  v_findings integer := 0;
  v_id uuid := gen_random_uuid();
  f record;
BEGIN
  -- One check per day, even when two workers start at once.
  PERFORM pg_advisory_xact_lock(hashtext('app.run_ledger_check'));
  SELECT * INTO v_run FROM app.ledger_check_runs WHERE business_date = p_business_date;
  IF FOUND THEN
    RETURN v_run;
  END IF;
  CREATE TEMP TABLE IF NOT EXISTS pg_temp.ledger_findings (
    kind text, fingerprint text, currency char(3), difference_minor bigint,
    ledger_account_id uuid, description text, details jsonb) ON COMMIT DROP;
  TRUNCATE pg_temp.ledger_findings;

  -- Balance projection and holds against the journal (the rebuild check).
  INSERT INTO pg_temp.ledger_findings
  SELECT CASE WHEN v.projected_posted <> v.computed_posted THEN 'PROJECTION_MISMATCH' ELSE 'HOLD_MISMATCH' END,
         'projection:' || v.account_id, a.currency,
         CASE WHEN v.projected_posted <> v.computed_posted
              THEN (v.computed_posted - v.projected_posted)::bigint
              ELSE (v.computed_held - v.projected_held)::bigint END,
         v.account_id, 'The balance projection differs from the journal',
         jsonb_build_object('projected_posted', v.projected_posted::text, 'computed_posted', v.computed_posted::text,
                            'projected_held', v.projected_held::text, 'computed_held', v.computed_held::text)
    FROM ledger.verify_balances() v JOIN ledger.ledger_accounts a ON a.id = v.account_id;

  -- Every transaction balanced per currency.
  INSERT INTO pg_temp.ledger_findings
  SELECT 'UNBALANCED_TRANSACTION', 'transaction:' || e.transaction_id, e.currency,
         sum(CASE e.side WHEN 'DEBIT' THEN e.amount_minor ELSE -e.amount_minor END)::bigint,
         NULL, 'A journal transaction is not balanced',
         jsonb_build_object('transaction_id', e.transaction_id)
    FROM ledger.journal_entries e
   GROUP BY e.transaction_id, e.currency
  HAVING sum(CASE e.side WHEN 'DEBIT' THEN e.amount_minor ELSE -e.amount_minor END) <> 0;

  -- No holder balance below zero, nor below its holds.
  INSERT INTO pg_temp.ledger_findings
  SELECT 'NEGATIVE_BALANCE', 'negative:' || a.id, a.currency, (b.held_minor - b.posted_minor)::bigint,
         a.id, 'A holder balance is below zero or below its holds',
         jsonb_build_object('posted', b.posted_minor::text, 'held', b.held_minor::text)
    FROM ledger.ledger_accounts a JOIN ledger.account_balances b ON b.account_id = a.id
   WHERE ledger.is_holder_family(a.family) AND (b.posted_minor < 0 OR b.held_minor > b.posted_minor);

  -- Trial balance per legal entity and currency: debit-normal accounts equal credit-normal ones.
  INSERT INTO pg_temp.ledger_findings
  SELECT 'TRIAL_BALANCE', 'trial:' || a.legal_entity || ':' || a.currency, a.currency,
         sum(CASE a.normal_side WHEN 'DEBIT' THEN b.posted_minor ELSE -b.posted_minor END)::bigint,
         NULL, 'Debit-side and credit-side accounts do not balance',
         jsonb_build_object('legal_entity', a.legal_entity)
    FROM ledger.ledger_accounts a JOIN ledger.account_balances b ON b.account_id = a.id
   GROUP BY a.legal_entity, a.currency
  HAVING sum(CASE a.normal_side WHEN 'DEBIT' THEN b.posted_minor ELSE -b.posted_minor END) <> 0;

  SELECT count(*) INTO v_findings FROM pg_temp.ledger_findings;
  INSERT INTO app.ledger_check_runs (id, business_date, status, findings, started_at)
  VALUES (v_id, p_business_date, CASE WHEN v_findings = 0 THEN 'PASSED' ELSE 'FAILED' END, v_findings, v_started)
  RETURNING * INTO v_run;

  FOR f IN SELECT * FROM pg_temp.ledger_findings LOOP
    INSERT INTO app.reconciliation_items (reference, source, kind, fingerprint, check_run_id, currency,
                                          difference_minor, ledger_account_id, description, details, due_at)
    VALUES ('RC-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10)), 'DAILY_CHECK',
            f.kind, f.fingerprint, v_id, f.currency, f.difference_minor, f.ledger_account_id,
            f.description, f.details, now() + p_due)
    ON CONFLICT (fingerprint) WHERE status <> 'RESOLVED' DO NOTHING;
  END LOOP;
  IF v_findings > 0 THEN
    INSERT INTO app.outbox_events (topic, aggregate_type, aggregate_id, dedupe_key, payload)
    VALUES ('ledger.check_failed', 'ledger_check_run', v_id, 'ledger-check:' || p_business_date,
            jsonb_build_object('business_date', p_business_date, 'findings', v_findings));
  END IF;
  RETURN v_run;
END
$$;

-- ---------------------------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------------------------
REVOKE ALL ON app.ledger_check_runs, app.reconciliation_items FROM PUBLIC;
REVOKE ALL ON FUNCTION app.run_ledger_check(date, interval), app.trg_pricing_rule_request_check(),
  app.trg_reconciliation_item_guard(), app.trg_reconciliation_item_insert(),
  ledger.trg_reserved_account_entry() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.run_ledger_check(date, interval), app.pricing_request(uuid, text) TO aurelius_app;
GRANT SELECT ON app.ledger_check_runs TO aurelius_app;
GRANT SELECT, INSERT ON app.reconciliation_items TO aurelius_app;
GRANT UPDATE (status, assigned_to, resolution, resolution_request_id, adjustment_transaction_id,
  resolved_at, updated_at) ON app.reconciliation_items TO aurelius_app;
GRANT INSERT ON app.fee_rules, app.tax_rules TO aurelius_app;
GRANT UPDATE (effective_to) ON app.fee_rules, app.tax_rules TO aurelius_app;
