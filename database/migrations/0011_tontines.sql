-- Phase 7, part 3: rotating tontines with fixed contributions, DIRECT mode (spec ch. 10, 17, 18;
-- ADR-0012).
--   1. A new operation type GROUP_CONTRIBUTION, priced by explicit rules like the others.
--   2. Groups, memberships, versioned rules and each member's consent. A rule version becomes the
--      active one only when every active member has accepted it (decision 7 of the Phase 7 plan:
--      a second responsible, or all members when there is one, and never a silent change).
--   3. Rounds (contribution_schedules) and one contribution per member and round. In DIRECT mode
--      each member pays the beneficiary of the round; no collective wallet exists (DEC-12).
--   4. A contribution is paid only by a payment order of the member themselves, with their PIN,
--      once (TC-D09, "une même contribution n'est jamais comptée deux fois"): enforced here, in the
--      transaction of the ledger posting.
--   5. Changing the beneficiary of a round is a proposal approved by the members concerned and a
--      second responsible (or all members) (TC-D10).
--   6. Reminders and lateness, run by the worker: nothing is ever debited by them (TC-D08).

-- ---------------------------------------------------------------------------------------------
-- 1. Operation type
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.fee_rules DROP CONSTRAINT fee_rules_operation_type_check;
ALTER TABLE app.fee_rules ADD CONSTRAINT fee_rules_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT', 'REFUND',
                            'CASH_DEPOSIT', 'CASH_WITHDRAWAL', 'PAYROLL', 'GROUP_CONTRIBUTION'));
ALTER TABLE app.tax_rules DROP CONSTRAINT tax_rules_operation_type_check;
ALTER TABLE app.tax_rules ADD CONSTRAINT tax_rules_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT', 'REFUND',
                            'CASH_DEPOSIT', 'CASH_WITHDRAWAL', 'PAYROLL', 'GROUP_CONTRIBUTION'));
ALTER TABLE app.payment_quotes DROP CONSTRAINT payment_quotes_operation_type_check;
ALTER TABLE app.payment_quotes ADD CONSTRAINT payment_quotes_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT',
                            'GROUP_CONTRIBUTION'));
ALTER TABLE app.payment_orders DROP CONSTRAINT payment_orders_operation_type_check;
ALTER TABLE app.payment_orders ADD CONSTRAINT payment_orders_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT',
                            'GROUP_CONTRIBUTION'));

-- The payer saw the beneficiary of the round (not a number they typed): its own lookup source,
-- which does not count against the anti-enumeration cap of account numbers.
ALTER TABLE app.beneficiary_lookups DROP CONSTRAINT beneficiary_lookups_source_check;
ALTER TABLE app.beneficiary_lookups ADD CONSTRAINT beneficiary_lookups_source_check
  CHECK (source IN ('ACCOUNT_NUMBER', 'MERCHANT_LOCATION', 'INVOICE', 'GROUP_CONTRIBUTION'));

-- ---------------------------------------------------------------------------------------------
-- 2. Groups, memberships, rule versions and consents (spec ch. 17 Group, GroupMembership)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.groups (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  name                    text        NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  kind                    text        NOT NULL CHECK (kind = 'ROTATING_FIXED'),
  currency                char(3)     NOT NULL REFERENCES ledger.currencies (code),
  -- DEC-12 is open: no collective wallet; every contribution goes to the round's beneficiary.
  holding_mode            text        NOT NULL CHECK (holding_mode = 'DIRECT'),
  status                  text        NOT NULL CHECK (status IN ('FORMING', 'ACTIVE', 'COMPLETED')),
  created_by              uuid        NOT NULL REFERENCES app.users (id),
  started_at              timestamptz,
  completed_at            timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'FORMING') = (started_at IS NULL)),
  CHECK ((status = 'COMPLETED') = (completed_at IS NOT NULL))
);

CREATE TABLE app.group_memberships (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id                uuid        NOT NULL REFERENCES app.groups (id),
  user_id                 uuid        NOT NULL REFERENCES app.users (id),
  -- The member's own account, chosen when they join: they pay from it and receive on it.
  payment_account_id      uuid        REFERENCES app.payment_accounts (id),
  role                    text        NOT NULL CHECK (role IN ('RESPONSIBLE', 'MEMBER')),
  status                  text        NOT NULL CHECK (status IN ('INVITED', 'ACTIVE', 'DECLINED')),
  invited_by              uuid        REFERENCES app.users (id),
  invited_at              timestamptz NOT NULL DEFAULT now(),
  joined_at               timestamptz,
  UNIQUE (group_id, user_id),
  CHECK ((status = 'ACTIVE') = (payment_account_id IS NOT NULL)),
  CHECK ((status = 'ACTIVE') = (joined_at IS NOT NULL))
);
CREATE INDEX group_memberships_user_idx ON app.group_memberships (user_id, status);

CREATE TABLE app.group_rule_versions (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id                uuid        NOT NULL REFERENCES app.groups (id),
  version_no              integer     NOT NULL CHECK (version_no >= 1),
  contribution_minor      bigint      NOT NULL CHECK (contribution_minor > 0),
  frequency               text        NOT NULL CHECK (frequency IN ('WEEKLY', 'MONTHLY')),
  start_date              date        NOT NULL,
  exit_terms              text        NOT NULL CHECK (length(exit_terms) BETWEEN 10 AND 1000),
  -- The beneficiary of each round, in order: membership ids, each active member exactly once.
  payout_order            uuid[]      NOT NULL CHECK (cardinality(payout_order) >= 2),
  -- What each member accepts (spec ch. 10 "consultent et acceptent les règles").
  rules_hash              text        NOT NULL CHECK (rules_hash ~ '^[0-9a-f]{64}$'),
  status                  text        NOT NULL CHECK (status IN ('PROPOSED', 'ACTIVE', 'SUPERSEDED')),
  proposed_by             uuid        NOT NULL REFERENCES app.users (id),
  activated_at            timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (group_id, version_no),
  CHECK ((status = 'PROPOSED') = (activated_at IS NULL) OR status = 'SUPERSEDED')
);
-- At most one active and one pending version per group.
CREATE UNIQUE INDEX group_rule_versions_active_idx ON app.group_rule_versions (group_id)
  WHERE status = 'ACTIVE';
CREATE UNIQUE INDEX group_rule_versions_proposed_idx ON app.group_rule_versions (group_id)
  WHERE status = 'PROPOSED';

-- A rule version never changes; it only becomes active, then superseded (spec ch. 10 "versionnée").
CREATE FUNCTION app.trg_group_rule_version_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'GROUP_IMMUTABLE: a rule version is never deleted' USING ERRCODE = 'AP016';
  END IF;
  IF (to_jsonb(NEW) - 'status' - 'activated_at') <> (to_jsonb(OLD) - 'status' - 'activated_at') THEN
    RAISE EXCEPTION 'GROUP_IMMUTABLE: a rule version never changes; propose a new one'
      USING ERRCODE = 'AP016';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'PROPOSED' AND NEW.status IN ('ACTIVE', 'SUPERSEDED'))
    OR (OLD.status = 'ACTIVE' AND NEW.status = 'SUPERSEDED')) THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: % -> %', OLD.status, NEW.status USING ERRCODE = 'AP016';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER group_rule_versions_guard BEFORE UPDATE OR DELETE ON app.group_rule_versions
  FOR EACH ROW EXECUTE FUNCTION app.trg_group_rule_version_guard();

-- One consent per member and version, for the exact rules they saw. Never changed or removed.
CREATE TABLE app.group_consents (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_version_id         uuid        NOT NULL REFERENCES app.group_rule_versions (id),
  membership_id           uuid        NOT NULL REFERENCES app.group_memberships (id),
  rules_hash              text        NOT NULL CHECK (rules_hash ~ '^[0-9a-f]{64}$'),
  created_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (rule_version_id, membership_id)
);
CREATE TRIGGER group_consents_append_only BEFORE UPDATE OR DELETE ON app.group_consents
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

CREATE FUNCTION app.trg_group_consent_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_ok boolean;
BEGIN
  SELECT v.rules_hash = NEW.rules_hash AND v.status = 'PROPOSED' AND m.status = 'ACTIVE'
         AND m.group_id = v.group_id
    INTO v_ok
    FROM app.group_rule_versions v, app.group_memberships m
   WHERE v.id = NEW.rule_version_id AND m.id = NEW.membership_id;
  IF NOT coalesce(v_ok, false) THEN
    RAISE EXCEPTION 'CONSENT_INVALID: an active member accepts the pending rules as shown'
      USING ERRCODE = 'AP016';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER group_consents_check BEFORE INSERT ON app.group_consents
  FOR EACH ROW EXECUTE FUNCTION app.trg_group_consent_check();

-- ---------------------------------------------------------------------------------------------
-- 3. Rounds and contributions (spec ch. 17 ContributionSchedule)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.contribution_schedules (
  id                          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id                    uuid        NOT NULL REFERENCES app.groups (id),
  round_no                    integer     NOT NULL CHECK (round_no >= 1),
  rule_version_id             uuid        NOT NULL REFERENCES app.group_rule_versions (id),
  beneficiary_membership_id   uuid        NOT NULL REFERENCES app.group_memberships (id),
  amount_minor                bigint      NOT NULL CHECK (amount_minor > 0),
  -- Payable from opens_on (Africa/Douala business date), due on due_on, late the day after.
  opens_on                    date        NOT NULL,
  due_on                      date        NOT NULL,
  status                      text        NOT NULL CHECK (status IN ('OPEN', 'COMPLETED')),
  completed_at                timestamptz,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (group_id, round_no),
  CHECK (opens_on <= due_on),
  CHECK ((status = 'COMPLETED') = (completed_at IS NOT NULL))
);

CREATE TABLE app.contributions (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  schedule_id             uuid        NOT NULL REFERENCES app.contribution_schedules (id),
  group_id                uuid        NOT NULL REFERENCES app.groups (id),
  membership_id           uuid        NOT NULL REFERENCES app.group_memberships (id),
  amount_minor            bigint      NOT NULL CHECK (amount_minor > 0),
  status                  text        NOT NULL CHECK (status IN ('DUE', 'LATE', 'PAID')),
  order_id                uuid        UNIQUE REFERENCES app.payment_orders (id),
  paid_at                 timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (schedule_id, membership_id),
  CHECK ((status = 'PAID') = (order_id IS NOT NULL)),
  CHECK ((status = 'PAID') = (paid_at IS NOT NULL))
);
CREATE INDEX contributions_membership_idx ON app.contributions (membership_id, status);

-- A round already paid into never changes its beneficiary or amount (TC-D10); a contribution
-- never pays its own beneficiary; PAID is final.
CREATE FUNCTION app.trg_contribution_schedule_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'GROUP_IMMUTABLE: a round is never deleted' USING ERRCODE = 'AP016';
  END IF;
  IF NEW.group_id <> OLD.group_id OR NEW.round_no <> OLD.round_no THEN
    RAISE EXCEPTION 'GROUP_IMMUTABLE: a round stays in its group and place' USING ERRCODE = 'AP016';
  END IF;
  IF OLD.status = 'COMPLETED' AND to_jsonb(NEW) - 'updated_at' <> to_jsonb(OLD) - 'updated_at' THEN
    RAISE EXCEPTION 'GROUP_IMMUTABLE: a completed round never changes' USING ERRCODE = 'AP016';
  END IF;
  IF (NEW.beneficiary_membership_id <> OLD.beneficiary_membership_id
      OR NEW.amount_minor <> OLD.amount_minor)
     AND EXISTS (SELECT 1 FROM app.contributions WHERE schedule_id = OLD.id AND status = 'PAID') THEN
    RAISE EXCEPTION 'GROUP_IMMUTABLE: a round already paid into keeps its beneficiary and amount'
      USING ERRCODE = 'AP016';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER contribution_schedules_guard BEFORE UPDATE OR DELETE ON app.contribution_schedules
  FOR EACH ROW EXECUTE FUNCTION app.trg_contribution_schedule_guard();

CREATE FUNCTION app.trg_contribution_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_beneficiary uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'GROUP_IMMUTABLE: a contribution is never deleted' USING ERRCODE = 'AP016';
  END IF;
  SELECT beneficiary_membership_id INTO v_beneficiary
    FROM app.contribution_schedules WHERE id = NEW.schedule_id;
  IF v_beneficiary = NEW.membership_id THEN
    RAISE EXCEPTION 'CONTRIBUTION_INVALID: the beneficiary does not pay themselves'
      USING ERRCODE = 'AP016';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DUE' THEN
      RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: contributions start DUE' USING ERRCODE = 'AP016';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.schedule_id <> OLD.schedule_id OR NEW.group_id <> OLD.group_id THEN
    RAISE EXCEPTION 'GROUP_IMMUTABLE: a contribution stays in its round' USING ERRCODE = 'AP016';
  END IF;
  -- An unpaid contribution changes member only when two rounds swap beneficiaries (TC-D10).
  IF OLD.status = 'PAID' THEN
    RAISE EXCEPTION 'CONTRIBUTION_PAID: a paid contribution never changes' USING ERRCODE = 'AP016';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'DUE' AND NEW.status IN ('LATE', 'PAID'))
    OR (OLD.status = 'LATE' AND NEW.status = 'PAID')) THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: % -> %', OLD.status, NEW.status USING ERRCODE = 'AP016';
  END IF;
  -- Only the completion of the member's own payment order marks a contribution paid.
  IF NEW.status = 'PAID' AND NOT EXISTS (
       SELECT 1 FROM app.payment_orders
        WHERE id = NEW.order_id AND contribution_id = NEW.id AND status = 'COMPLETED') THEN
    RAISE EXCEPTION 'CONTRIBUTION_INVALID: only a completed payment order pays a contribution'
      USING ERRCODE = 'AP016';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER contributions_guard BEFORE INSERT OR UPDATE OR DELETE ON app.contributions
  FOR EACH ROW EXECUTE FUNCTION app.trg_contribution_guard();

-- ---------------------------------------------------------------------------------------------
-- 4. A contribution is paid by the member's own payment order, once
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.payment_quotes
  ADD COLUMN contribution_id uuid REFERENCES app.contributions (id);
ALTER TABLE app.payment_quotes DROP CONSTRAINT payment_quotes_target;
ALTER TABLE app.payment_quotes ADD CONSTRAINT payment_quotes_target CHECK (CASE operation_type
    WHEN 'BILL_PAYMENT' THEN invoice_id IS NOT NULL AND contribution_id IS NULL
    WHEN 'MERCHANT_PAYMENT' THEN (invoice_id IS NOT NULL OR merchant_location_id IS NOT NULL)
                                 AND contribution_id IS NULL
    WHEN 'GROUP_CONTRIBUTION' THEN contribution_id IS NOT NULL
                                   AND invoice_id IS NULL AND merchant_location_id IS NULL
    ELSE invoice_id IS NULL AND merchant_location_id IS NULL AND contribution_id IS NULL END);

-- Immutable like the other parties of an order (the order guard compares every other column).
ALTER TABLE app.payment_orders
  ADD COLUMN contribution_id uuid REFERENCES app.contributions (id);
-- The last line of defence: one completed order per contribution, whatever happens upstream.
CREATE UNIQUE INDEX payment_orders_contribution_paid_once_idx ON app.payment_orders (contribution_id)
  WHERE status = 'COMPLETED' AND contribution_id IS NOT NULL;

-- An order for a contribution copies its quote, and is the member's own (TC-D09).
CREATE FUNCTION app.trg_contribution_order_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_q record;
  v_ok boolean;
BEGIN
  SELECT contribution_id INTO v_q FROM app.payment_quotes WHERE id = NEW.quote_id;
  IF v_q.contribution_id IS DISTINCT FROM NEW.contribution_id THEN
    RAISE EXCEPTION 'CONTRIBUTION_INVALID: the order must copy its quote' USING ERRCODE = 'AP016';
  END IF;
  IF NEW.contribution_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT m.user_id = NEW.user_id AND m.payment_account_id = NEW.payer_account_id
         AND NEW.operation_type = 'GROUP_CONTRIBUTION'
    INTO v_ok
    FROM app.contributions c JOIN app.group_memberships m ON m.id = c.membership_id
   WHERE c.id = NEW.contribution_id;
  IF NOT coalesce(v_ok, false) THEN
    RAISE EXCEPTION 'CONTRIBUTION_INVALID: only the member pays their contribution, from their account'
      USING ERRCODE = 'AP016';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER payment_orders_contribution_check BEFORE INSERT ON app.payment_orders
  FOR EACH ROW EXECUTE FUNCTION app.trg_contribution_order_check();

-- When the member's order completes (in the transaction of the ledger posting), its contribution
-- becomes PAID; it must still be due, for this amount, to the round's current beneficiary. Then a
-- round fully paid is COMPLETED, and the group once its last round is.
CREATE FUNCTION app.trg_contribution_order_completed() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_c record;
  v_left integer;
BEGIN
  IF NEW.contribution_id IS NULL OR NEW.status <> 'COMPLETED' OR OLD.status = 'COMPLETED' THEN
    RETURN NEW;
  END IF;
  SELECT c.id, c.status, c.amount_minor, c.schedule_id, s.group_id, s.opens_on,
         b.payment_account_id AS beneficiary_account_id
    INTO v_c
    FROM app.contributions c
    JOIN app.contribution_schedules s ON s.id = c.schedule_id
    JOIN app.group_memberships b ON b.id = s.beneficiary_membership_id
   WHERE c.id = NEW.contribution_id
     FOR UPDATE OF c;
  IF v_c.status NOT IN ('DUE', 'LATE') OR v_c.amount_minor <> NEW.principal_minor
     OR v_c.beneficiary_account_id <> NEW.payee_account_id
     OR v_c.opens_on > (now() AT TIME ZONE 'Africa/Douala')::date THEN
    RAISE EXCEPTION 'CONTRIBUTION_NOT_PAYABLE: not due, or no longer for this amount or beneficiary'
      USING ERRCODE = 'AP016';
  END IF;
  UPDATE app.contributions
     SET status = 'PAID', order_id = NEW.id, paid_at = NEW.completed_at, updated_at = now()
   WHERE id = v_c.id;

  SELECT count(*) INTO v_left FROM app.contributions
   WHERE schedule_id = v_c.schedule_id AND status <> 'PAID';
  IF v_left = 0 THEN
    UPDATE app.contribution_schedules SET status = 'COMPLETED', completed_at = now(), updated_at = now()
     WHERE id = v_c.schedule_id;
    IF NOT EXISTS (SELECT 1 FROM app.contribution_schedules
                    WHERE group_id = v_c.group_id AND status <> 'COMPLETED') THEN
      UPDATE app.groups SET status = 'COMPLETED', completed_at = now(), updated_at = now()
       WHERE id = v_c.group_id;
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER payment_orders_contribution_completed AFTER UPDATE OF status ON app.payment_orders
  FOR EACH ROW EXECUTE FUNCTION app.trg_contribution_order_completed();

-- ---------------------------------------------------------------------------------------------
-- 5. Changing the beneficiary of a round (spec ch. 17 Distribution, TC-D10)
-- ---------------------------------------------------------------------------------------------
-- In DIRECT mode a "distribution" is the order of the rounds: a proposal swaps the beneficiaries
-- of two rounds not yet paid into. It applies only once every required member has approved it.
CREATE TABLE app.distribution_proposals (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id                uuid        NOT NULL REFERENCES app.groups (id),
  schedule_a_id           uuid        NOT NULL REFERENCES app.contribution_schedules (id),
  schedule_b_id           uuid        NOT NULL REFERENCES app.contribution_schedules (id),
  reason                  text        NOT NULL CHECK (length(reason) BETWEEN 3 AND 200),
  proposed_by             uuid        NOT NULL REFERENCES app.group_memberships (id),
  -- Who must approve, fixed when proposed: the two members concerned and a second responsible
  -- (or every member when the group has one responsible).
  required_approvers      uuid[]      NOT NULL CHECK (cardinality(required_approvers) >= 2),
  status                  text        NOT NULL CHECK (status IN ('PENDING', 'APPLIED', 'REJECTED')),
  decided_at              timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  CHECK (schedule_a_id <> schedule_b_id),
  CHECK ((status = 'PENDING') = (decided_at IS NULL))
);
CREATE INDEX distribution_proposals_group_idx ON app.distribution_proposals (group_id, created_at DESC);

CREATE FUNCTION app.trg_distribution_proposal_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'GROUP_IMMUTABLE: a proposal is never deleted' USING ERRCODE = 'AP016';
  END IF;
  IF (to_jsonb(NEW) - 'status' - 'decided_at') <> (to_jsonb(OLD) - 'status' - 'decided_at')
     OR OLD.status <> 'PENDING' THEN
    RAISE EXCEPTION 'GROUP_IMMUTABLE: a proposal is decided once and never changes'
      USING ERRCODE = 'AP016';
  END IF;
  IF NEW.status = 'APPLIED' AND EXISTS (
       SELECT 1 FROM unnest(OLD.required_approvers) r(m)
        WHERE NOT EXISTS (SELECT 1 FROM app.distribution_approvals a
                           WHERE a.proposal_id = OLD.id AND a.membership_id = r.m
                             AND a.decision = 'APPROVE')) THEN
    RAISE EXCEPTION 'APPROVALS_MISSING: every required member must approve' USING ERRCODE = 'AP016';
  END IF;
  RETURN NEW;
END
$$;

CREATE TABLE app.distribution_approvals (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  proposal_id             uuid        NOT NULL REFERENCES app.distribution_proposals (id),
  membership_id           uuid        NOT NULL REFERENCES app.group_memberships (id),
  decision                text        NOT NULL CHECK (decision IN ('APPROVE', 'REJECT')),
  created_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (proposal_id, membership_id)
);
CREATE TRIGGER distribution_approvals_append_only BEFORE UPDATE OR DELETE ON app.distribution_approvals
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();
CREATE TRIGGER distribution_proposals_guard BEFORE UPDATE OR DELETE ON app.distribution_proposals
  FOR EACH ROW EXECUTE FUNCTION app.trg_distribution_proposal_guard();

-- ---------------------------------------------------------------------------------------------
-- 6. Calls, reminders and lateness (worker). Notifications only: never a debit (TC-D08).
-- ---------------------------------------------------------------------------------------------
-- p_reminder_days: PLACEHOLDER (Phase 7 plan), 2 days before the due date. A contribution still
-- due after its due date is LATE, visible to the group (spec ch. 10 "un état visible").
CREATE FUNCTION app.run_group_schedules(p_reminder_days integer) RETURNS TABLE (called integer, reminded integer, late integer)
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Africa/Douala')::date;
BEGIN
  IF p_reminder_days IS NULL OR p_reminder_days < 0 OR p_reminder_days > 30 THEN
    RAISE EXCEPTION 'INVALID_ARGUMENT: reminder days between 0 and 30' USING ERRCODE = '22023';
  END IF;
  WITH due AS (
    SELECT c.id, m.user_id, c.group_id FROM app.contributions c
      JOIN app.contribution_schedules s ON s.id = c.schedule_id
      JOIN app.group_memberships m ON m.id = c.membership_id
     WHERE c.status = 'DUE' AND s.opens_on <= v_today),
  ins AS (
    INSERT INTO app.outbox_events (topic, aggregate_type, aggregate_id, dedupe_key, payload)
    SELECT 'group.contribution_called', 'contribution', id::text, id || ':called',
           jsonb_build_object('contribution_id', id::text, 'group_id', group_id::text,
                              'user_id', user_id::text)
      FROM due
    ON CONFLICT (topic, dedupe_key) DO NOTHING RETURNING 1)
  SELECT count(*)::int INTO called FROM ins;

  WITH soon AS (
    SELECT c.id, m.user_id, c.group_id FROM app.contributions c
      JOIN app.contribution_schedules s ON s.id = c.schedule_id
      JOIN app.group_memberships m ON m.id = c.membership_id
     WHERE c.status = 'DUE' AND s.opens_on <= v_today AND s.due_on - p_reminder_days <= v_today),
  ins AS (
    INSERT INTO app.outbox_events (topic, aggregate_type, aggregate_id, dedupe_key, payload)
    SELECT 'group.contribution_reminder', 'contribution', id::text, id || ':reminder',
           jsonb_build_object('contribution_id', id::text, 'group_id', group_id::text,
                              'user_id', user_id::text)
      FROM soon
    ON CONFLICT (topic, dedupe_key) DO NOTHING RETURNING 1)
  SELECT count(*)::int INTO reminded FROM ins;

  WITH upd AS (
    UPDATE app.contributions c SET status = 'LATE', updated_at = now()
      FROM app.contribution_schedules s
     WHERE s.id = c.schedule_id AND c.status = 'DUE' AND s.due_on < v_today
    RETURNING c.id, c.group_id, c.membership_id),
  ins AS (
    INSERT INTO app.outbox_events (topic, aggregate_type, aggregate_id, dedupe_key, payload)
    SELECT 'group.contribution_late', 'contribution', u.id::text, u.id || ':late',
           jsonb_build_object('contribution_id', u.id::text, 'group_id', u.group_id::text,
                              'user_id', m.user_id::text)
      FROM upd u JOIN app.group_memberships m ON m.id = u.membership_id
    ON CONFLICT (topic, dedupe_key) DO NOTHING RETURNING 1)
  SELECT count(*)::int INTO late FROM ins;
  RETURN NEXT;
END
$$;

-- ---------------------------------------------------------------------------------------------
-- Privileges (no DELETE).
-- ---------------------------------------------------------------------------------------------
REVOKE ALL ON app.groups, app.group_memberships, app.group_rule_versions, app.group_consents,
  app.contribution_schedules, app.contributions, app.distribution_proposals,
  app.distribution_approvals FROM PUBLIC;
REVOKE ALL ON FUNCTION app.trg_group_rule_version_guard(), app.trg_group_consent_check(),
  app.trg_contribution_schedule_guard(), app.trg_contribution_guard(),
  app.trg_contribution_order_check(), app.trg_contribution_order_completed(),
  app.trg_distribution_proposal_guard() FROM PUBLIC;
GRANT SELECT, INSERT ON app.group_consents, app.distribution_approvals TO aurelius_app;
GRANT SELECT, INSERT, UPDATE ON app.groups, app.group_memberships, app.group_rule_versions,
  app.contribution_schedules, app.contributions, app.distribution_proposals TO aurelius_app;
