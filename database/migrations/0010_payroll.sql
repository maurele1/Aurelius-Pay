-- Phase 7, part 1: employer funding and payroll (spec ch. 4, 8, 13, 17, 18; ADR-0011).
--   1. Two payroll roles: PAYROLL_PREPARER and PAYROLL_APPROVER (spec ch. 4).
--   2. A new operation type PAYROLL, priced by explicit rules like the others (never zero by default).
--   3. Funding requests: an employer announces a bank transfer; only the (SIMULATED) bank's signed
--      notice, quoting the transfer reference with the exact amount, credits its account, once.
--   4. Payroll batches, versions and items. A version is checked, then approved by someone other
--      than its preparer; from then on its payees and amounts never change (TC-D07). A correction is
--      a new version, which supersedes the previous one and its approval.
--   5. Each line is paid on its own, with the PIN and the portal passkey of an approver who did not
--      prepare it (DEC-03 default). A reference of an employer and period is paid at most once,
--      enforced by a unique index (TC-D06).

-- ---------------------------------------------------------------------------------------------
-- 1. Roles
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.organization_memberships DROP CONSTRAINT organization_memberships_role_check;
ALTER TABLE app.organization_memberships ADD CONSTRAINT organization_memberships_role_check
  CHECK (role IN ('OWNER', 'MANAGER', 'CASHIER', 'PAYROLL_PREPARER', 'PAYROLL_APPROVER'));

-- ---------------------------------------------------------------------------------------------
-- 2. Operation type
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.fee_rules DROP CONSTRAINT fee_rules_operation_type_check;
ALTER TABLE app.fee_rules ADD CONSTRAINT fee_rules_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT', 'REFUND',
                            'CASH_DEPOSIT', 'CASH_WITHDRAWAL', 'PAYROLL'));
ALTER TABLE app.tax_rules DROP CONSTRAINT tax_rules_operation_type_check;
ALTER TABLE app.tax_rules ADD CONSTRAINT tax_rules_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT', 'REFUND',
                            'CASH_DEPOSIT', 'CASH_WITHDRAWAL', 'PAYROLL'));

-- ---------------------------------------------------------------------------------------------
-- 3. Funding requests (spec ch. 8: "un approvisionnement annoncé" is not "un crédit disponible")
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.funding_requests (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id         uuid        NOT NULL REFERENCES app.organizations (id),
  payment_account_id      uuid        NOT NULL REFERENCES app.payment_accounts (id),
  currency                char(3)     NOT NULL REFERENCES ledger.currencies (code),
  amount_minor            bigint      NOT NULL CHECK (amount_minor > 0),
  -- The reference the employer writes on its bank transfer; the settlement must quote it.
  transfer_reference      text        NOT NULL UNIQUE CHECK (transfer_reference ~ '^FD-[0-9A-Z]{10}$'),
  requested_by            uuid        NOT NULL REFERENCES app.users (id),
  status                  text        NOT NULL CHECK (status IN ('AWAITING_SETTLEMENT', 'SETTLED')),
  settlement_reference    text        UNIQUE CHECK (settlement_reference IS NULL
                                        OR length(settlement_reference) BETWEEN 3 AND 64),
  settlement_simulation   boolean,
  journal_transaction_id  uuid        UNIQUE REFERENCES ledger.journal_transactions (id),
  settled_at              timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  -- Never credited before a confirmed settlement.
  CHECK ((status = 'SETTLED') = (journal_transaction_id IS NOT NULL)),
  CHECK ((status = 'SETTLED') = (settlement_reference IS NOT NULL)),
  CHECK ((status = 'SETTLED') = (settled_at IS NOT NULL))
);
CREATE INDEX funding_requests_org_idx ON app.funding_requests (organization_id, created_at DESC);

CREATE FUNCTION app.trg_funding_request_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'AWAITING_SETTLEMENT' THEN
      RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: funding starts at AWAITING_SETTLEMENT'
        USING ERRCODE = 'AP015';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM app.payment_accounts
                    WHERE id = NEW.payment_account_id AND organization_id = NEW.organization_id
                      AND currency = NEW.currency) THEN
      RAISE EXCEPTION 'FUNDING_MISMATCH: an organization funds its own account'
        USING ERRCODE = 'AP015';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - 'status' - 'settlement_reference' - 'settlement_simulation'
        - 'journal_transaction_id' - 'settled_at' - 'updated_at')
     <> (to_jsonb(OLD) - 'status' - 'settlement_reference' - 'settlement_simulation'
        - 'journal_transaction_id' - 'settled_at' - 'updated_at') THEN
    RAISE EXCEPTION 'REQUEST_IMMUTABLE: amount and parties never change' USING ERRCODE = 'AP015';
  END IF;
  IF OLD.status = 'SETTLED' THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: SETTLED is final' USING ERRCODE = 'AP015';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER funding_requests_guard BEFORE INSERT OR UPDATE ON app.funding_requests
  FOR EACH ROW EXECUTE FUNCTION app.trg_funding_request_guard();

-- A notice credits a liquidity request or a funding request, never both.
ALTER TABLE app.bank_settlement_notices
  ADD COLUMN funding_request_id uuid REFERENCES app.funding_requests (id);
ALTER TABLE app.bank_settlement_notices DROP CONSTRAINT bank_settlement_notices_check;
ALTER TABLE app.bank_settlement_notices ADD CONSTRAINT bank_settlement_notices_credit_check
  CHECK ((outcome = 'CREDITED') = (num_nonnulls(liquidity_request_id, funding_request_id) = 1)
         AND num_nonnulls(liquidity_request_id, funding_request_id) <= 1);

-- ---------------------------------------------------------------------------------------------
-- 4. Payroll batches (spec ch. 17 PayrollBatch: employer, period, version, fingerprint, approvers)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.payroll_batches (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id    uuid        NOT NULL REFERENCES app.organizations (id),
  payment_account_id uuid        NOT NULL REFERENCES app.payment_accounts (id),
  -- The pay period, "YYYY-MM".
  period             text        NOT NULL CHECK (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  currency           char(3)     NOT NULL REFERENCES ledger.currencies (code),
  label              text        CHECK (label IS NULL OR length(label) BETWEEN 2 AND 80),
  created_by         uuid        NOT NULL REFERENCES app.users (id),
  current_version    integer     NOT NULL DEFAULT 0 CHECK (current_version >= 0),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payroll_batches_org_idx ON app.payroll_batches (organization_id, created_at DESC, id DESC);

CREATE FUNCTION app.trg_payroll_batch_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM app.payment_accounts
                    WHERE id = NEW.payment_account_id AND organization_id = NEW.organization_id
                      AND currency = NEW.currency) THEN
      RAISE EXCEPTION 'PAYROLL_MISMATCH: salaries are paid from the employer''s own account'
        USING ERRCODE = 'AP015';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - 'current_version' - 'updated_at') <> (to_jsonb(OLD) - 'current_version' - 'updated_at')
     OR NEW.current_version < OLD.current_version THEN
    RAISE EXCEPTION 'PAYROLL_IMMUTABLE: a batch only gains versions' USING ERRCODE = 'AP015';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER payroll_batches_guard BEFORE INSERT OR UPDATE ON app.payroll_batches
  FOR EACH ROW EXECUTE FUNCTION app.trg_payroll_batch_guard();

-- One uploaded file = one version. Only the latest version is live; the others are SUPERSEDED.
CREATE TABLE app.payroll_batch_versions (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id           uuid        NOT NULL REFERENCES app.payroll_batches (id),
  organization_id    uuid        NOT NULL REFERENCES app.organizations (id),
  version_no         integer     NOT NULL CHECK (version_no >= 1),
  prepared_by        uuid        NOT NULL REFERENCES app.users (id),
  -- SHA-256 of the uploaded file, for the record (the file itself is not kept).
  source_sha256      text        NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  line_count         integer     NOT NULL CHECK (line_count >= 1),
  status             text        NOT NULL CHECK (status IN ('DRAFT', 'VALIDATED', 'APPROVED', 'SUPERSEDED')),
  -- Set by the last check (POST /payroll-batches/{id}/validate).
  validated_at       timestamptz,
  error_count        integer     CHECK (error_count IS NULL OR error_count >= 0),
  payable_count      integer     CHECK (payable_count IS NULL OR payable_count >= 0),
  total_net_minor    bigint      CHECK (total_net_minor IS NULL OR total_net_minor >= 0),
  total_debit_minor  bigint      CHECK (total_debit_minor IS NULL OR total_debit_minor >= 0),
  -- Set once, at approval: the fingerprint of every line as approved.
  content_hash       text        CHECK (content_hash IS NULL OR content_hash ~ '^[0-9a-f]{64}$'),
  approved_by        uuid        REFERENCES app.users (id),
  approved_at        timestamptz,
  payable_until      timestamptz,
  superseded_at      timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (batch_id, version_no),
  -- Two-person rule (spec ch. 4, 8): the preparer never approves their own version.
  CHECK (approved_by IS NULL OR approved_by <> prepared_by),
  CHECK ((approved_by IS NULL) = (approved_at IS NULL)),
  CHECK ((approved_by IS NULL) = (content_hash IS NULL)),
  CHECK ((approved_by IS NULL) = (payable_until IS NULL)),
  CHECK (status NOT IN ('VALIDATED', 'APPROVED') OR (validated_at IS NOT NULL AND error_count = 0)),
  CHECK (status <> 'APPROVED' OR approved_by IS NOT NULL),
  CHECK ((status = 'SUPERSEDED') = (superseded_at IS NOT NULL))
);
CREATE UNIQUE INDEX payroll_batch_versions_live_idx
  ON app.payroll_batch_versions (batch_id) WHERE status <> 'SUPERSEDED';

CREATE FUNCTION app.trg_payroll_version_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_ok boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' OR NEW.approved_by IS NOT NULL OR NEW.validated_at IS NOT NULL THEN
      RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: a version starts as an unchecked DRAFT'
        USING ERRCODE = 'AP015';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM app.payroll_batches
                    WHERE id = NEW.batch_id AND organization_id = NEW.organization_id) THEN
      RAISE EXCEPTION 'PAYROLL_MISMATCH: the version belongs to its batch''s employer'
        USING ERRCODE = 'AP015';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - 'status' - 'validated_at' - 'error_count' - 'payable_count' - 'total_net_minor'
        - 'total_debit_minor' - 'content_hash' - 'approved_by' - 'approved_at' - 'payable_until'
        - 'superseded_at' - 'updated_at')
     <> (to_jsonb(OLD) - 'status' - 'validated_at' - 'error_count' - 'payable_count' - 'total_net_minor'
        - 'total_debit_minor' - 'content_hash' - 'approved_by' - 'approved_at' - 'payable_until'
        - 'superseded_at' - 'updated_at') THEN
    RAISE EXCEPTION 'PAYROLL_IMMUTABLE: a version keeps its batch, number and preparer'
      USING ERRCODE = 'AP015';
  END IF;
  -- The check results change only before approval.
  IF OLD.status NOT IN ('DRAFT', 'VALIDATED') AND (
       NEW.validated_at IS DISTINCT FROM OLD.validated_at OR NEW.error_count IS DISTINCT FROM OLD.error_count
       OR NEW.payable_count IS DISTINCT FROM OLD.payable_count
       OR NEW.total_net_minor IS DISTINCT FROM OLD.total_net_minor
       OR NEW.total_debit_minor IS DISTINCT FROM OLD.total_debit_minor) THEN
    RAISE EXCEPTION 'PAYROLL_IMMUTABLE: an approved version is never re-checked' USING ERRCODE = 'AP015';
  END IF;
  -- The approval is given once, on the VALIDATED -> APPROVED transition, and never changes.
  IF OLD.approved_by IS NOT NULL AND (NEW.approved_by IS DISTINCT FROM OLD.approved_by
       OR NEW.approved_at IS DISTINCT FROM OLD.approved_at OR NEW.content_hash IS DISTINCT FROM OLD.content_hash
       OR NEW.payable_until IS DISTINCT FROM OLD.payable_until) THEN
    RAISE EXCEPTION 'PAYROLL_IMMUTABLE: an approval never changes' USING ERRCODE = 'AP015';
  END IF;
  IF OLD.approved_by IS NULL AND NEW.approved_by IS NOT NULL
     AND NOT (OLD.status = 'VALIDATED' AND NEW.status = 'APPROVED') THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: only a VALIDATED version is approved' USING ERRCODE = 'AP015';
  END IF;
  IF NEW.status <> OLD.status THEN
    v_ok := CASE OLD.status
      WHEN 'DRAFT'     THEN NEW.status IN ('VALIDATED', 'SUPERSEDED')
      WHEN 'VALIDATED' THEN NEW.status IN ('DRAFT', 'APPROVED', 'SUPERSEDED')
      WHEN 'APPROVED'  THEN NEW.status = 'SUPERSEDED'
      ELSE false
    END;
    IF NOT v_ok THEN
      RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: % -> %', OLD.status, NEW.status USING ERRCODE = 'AP015';
    END IF;
  END IF;
  IF NEW.status = 'APPROVED' AND OLD.status <> 'APPROVED' AND EXISTS (
       SELECT 1 FROM app.payroll_items
        WHERE version_id = NEW.id AND (cardinality(errors) > 0 OR fee_minor IS NULL)) THEN
    RAISE EXCEPTION 'PAYROLL_NOT_APPROVABLE: every line must be checked and without error'
      USING ERRCODE = 'AP015';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER payroll_batch_versions_guard BEFORE INSERT OR UPDATE ON app.payroll_batch_versions
  FOR EACH ROW EXECUTE FUNCTION app.trg_payroll_version_guard();

-- ---------------------------------------------------------------------------------------------
-- Payroll items (spec ch. 17 PayrollItem: batch, employee, destination, amount, unique reference,
-- linked order). Minimal data (Marc's decision 5): line reference, AURELIUS number, net, currency.
-- An item is itself the payment order of its line: priced at the check, paid once, in the ledger.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.payroll_items (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id              uuid        NOT NULL REFERENCES app.payroll_batch_versions (id),
  batch_id                uuid        NOT NULL REFERENCES app.payroll_batches (id),
  organization_id         uuid        NOT NULL REFERENCES app.organizations (id),
  payer_account_id        uuid        NOT NULL REFERENCES app.payment_accounts (id),
  period                  text        NOT NULL,
  currency                char(3)     NOT NULL,
  line_no                 integer     NOT NULL CHECK (line_no >= 1),
  line_reference          text        NOT NULL CHECK (line_reference ~ '^[A-Za-z0-9_./-]{1,40}$'),
  account_number          text        NOT NULL CHECK (account_number ~ '^AP[A-Z]{2}[0-9]{16}$'),
  net_minor               bigint      NOT NULL CHECK (net_minor > 0),
  -- An explicit regularization says why (spec ch. 8); it uses its own reference.
  adjustment_reason       text        CHECK (adjustment_reason IS NULL OR length(adjustment_reason) BETWEEN 3 AND 200),
  -- Set by the check: the account found, the errors, and the price of the line.
  payee_account_id        uuid        REFERENCES app.payment_accounts (id),
  errors                  text[]      NOT NULL DEFAULT '{}',
  fee_minor               bigint      CHECK (fee_minor IS NULL OR fee_minor >= 0),
  tax_total_minor         bigint      CHECK (tax_total_minor IS NULL OR tax_total_minor >= 0),
  total_debit_minor       bigint,
  fee_rule_id             uuid        REFERENCES app.fee_rules (id),
  taxes                   jsonb,
  placeholder_pricing     boolean,
  status                  text        NOT NULL DEFAULT 'PENDING'
                                      CHECK (status IN ('PENDING', 'SKIPPED', 'PAID', 'FAILED')),
  status_reason           text        CHECK (status_reason IS NULL OR status_reason ~ '^[A-Z_]{3,64}$'),
  journal_transaction_id  uuid        UNIQUE REFERENCES ledger.journal_transactions (id),
  paid_by                 uuid        REFERENCES app.users (id),
  paid_at                 timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (version_id, line_no),
  CHECK (errors <@ ARRAY['DUPLICATE_REFERENCE', 'ACCOUNT_UNKNOWN', 'BENEFICIARY_INACTIVE',
           'BENEFICIARY_NOT_PERSON', 'CURRENCY_MISMATCH', 'REFERENCE_ALREADY_PAID',
           'PRICING_NOT_CONFIGURED']::text[]),
  CHECK (num_nulls(fee_minor, tax_total_minor, total_debit_minor, fee_rule_id, taxes, placeholder_pricing)
           IN (0, 6)),
  CHECK (fee_minor IS NULL OR total_debit_minor = net_minor + fee_minor + tax_total_minor),
  CHECK (taxes IS NULL OR jsonb_typeof(taxes) = 'array'),
  CHECK (fee_minor IS NULL OR payee_account_id IS NOT NULL),
  CHECK ((status = 'PAID') = (journal_transaction_id IS NOT NULL)),
  CHECK ((status = 'PAID') = (paid_at IS NOT NULL)),
  CHECK ((status IN ('PAID', 'FAILED')) = (paid_by IS NOT NULL)),
  CHECK (status NOT IN ('PAID', 'FAILED') OR (cardinality(errors) = 0 AND fee_minor IS NOT NULL))
);
CREATE INDEX payroll_items_version_idx ON app.payroll_items (version_id, line_no);
CREATE INDEX payroll_items_reference_idx ON app.payroll_items (organization_id, period, line_reference);
CREATE INDEX payroll_items_payee_paid_idx
  ON app.payroll_items (payee_account_id, paid_at) WHERE status = 'PAID';
-- TC-D06: a reference of an employer and period is paid at most once, whatever the version.
CREATE UNIQUE INDEX payroll_items_paid_once_idx
  ON app.payroll_items (organization_id, period, line_reference) WHERE status = 'PAID';

CREATE FUNCTION app.trg_payroll_item_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_version record;
  v_batch record;
BEGIN
  SELECT status, batch_id, organization_id, prepared_by INTO v_version
    FROM app.payroll_batch_versions WHERE id = NEW.version_id;
  IF TG_OP = 'INSERT' THEN
    SELECT organization_id, payment_account_id, period, currency INTO v_batch
      FROM app.payroll_batches WHERE id = NEW.batch_id;
    IF v_version.status <> 'DRAFT' OR v_version.batch_id <> NEW.batch_id
       OR v_batch.organization_id <> NEW.organization_id OR v_batch.payment_account_id <> NEW.payer_account_id
       OR v_batch.period <> NEW.period OR v_batch.currency <> NEW.currency THEN
      RAISE EXCEPTION 'PAYROLL_MISMATCH: a line is added to a DRAFT version of its batch'
        USING ERRCODE = 'AP015';
    END IF;
    IF NEW.status <> 'PENDING' OR NEW.paid_by IS NOT NULL THEN
      RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: a line starts PENDING' USING ERRCODE = 'AP015';
    END IF;
    RETURN NEW;
  END IF;
  -- What the employer uploaded never changes (TC-D07): a correction is a new version.
  IF (to_jsonb(NEW) - 'payee_account_id' - 'errors' - 'fee_minor' - 'tax_total_minor'
        - 'total_debit_minor' - 'fee_rule_id' - 'taxes' - 'placeholder_pricing' - 'status'
        - 'status_reason' - 'journal_transaction_id' - 'paid_by' - 'paid_at' - 'updated_at')
     <> (to_jsonb(OLD) - 'payee_account_id' - 'errors' - 'fee_minor' - 'tax_total_minor'
        - 'total_debit_minor' - 'fee_rule_id' - 'taxes' - 'placeholder_pricing' - 'status'
        - 'status_reason' - 'journal_transaction_id' - 'paid_by' - 'paid_at' - 'updated_at') THEN
    RAISE EXCEPTION 'PAYROLL_IMMUTABLE: a line never changes; upload a new version'
      USING ERRCODE = 'AP015';
  END IF;
  -- The check (payee, errors, price, skip of an identical paid line) runs only before approval.
  IF (NEW.payee_account_id IS DISTINCT FROM OLD.payee_account_id OR NEW.errors IS DISTINCT FROM OLD.errors
      OR NEW.fee_minor IS DISTINCT FROM OLD.fee_minor OR NEW.tax_total_minor IS DISTINCT FROM OLD.tax_total_minor
      OR NEW.total_debit_minor IS DISTINCT FROM OLD.total_debit_minor
      OR NEW.fee_rule_id IS DISTINCT FROM OLD.fee_rule_id OR NEW.taxes IS DISTINCT FROM OLD.taxes
      OR NEW.placeholder_pricing IS DISTINCT FROM OLD.placeholder_pricing
      OR (NEW.status <> OLD.status AND (OLD.status = 'SKIPPED' OR NEW.status = 'SKIPPED')))
     AND v_version.status NOT IN ('DRAFT', 'VALIDATED') THEN
    RAISE EXCEPTION 'PAYROLL_IMMUTABLE: an approved line is never re-checked' USING ERRCODE = 'AP015';
  END IF;
  IF NEW.status <> OLD.status THEN
    IF OLD.status IN ('PAID', 'FAILED') THEN
      RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: % is final', OLD.status USING ERRCODE = 'AP015';
    END IF;
    IF NEW.status IN ('PAID', 'FAILED') THEN
      -- Paid only from a live approved version, by someone other than its preparer.
      IF OLD.status <> 'PENDING' OR v_version.status <> 'APPROVED' THEN
        RAISE EXCEPTION 'PAYROLL_NOT_PAYABLE: only a PENDING line of an approved version is paid'
          USING ERRCODE = 'AP015';
      END IF;
      IF NEW.paid_by = v_version.prepared_by THEN
        RAISE EXCEPTION 'PAYROLL_NOT_PAYABLE: the preparer never pays the lines they prepared'
          USING ERRCODE = 'AP015';
      END IF;
    END IF;
  ELSIF NEW.journal_transaction_id IS DISTINCT FROM OLD.journal_transaction_id
        OR NEW.paid_by IS DISTINCT FROM OLD.paid_by OR NEW.paid_at IS DISTINCT FROM OLD.paid_at
        OR (NEW.status_reason IS DISTINCT FROM OLD.status_reason AND OLD.status IN ('PAID', 'FAILED')) THEN
    RAISE EXCEPTION 'PAYROLL_IMMUTABLE: a paid or refused line never changes' USING ERRCODE = 'AP015';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER payroll_items_guard BEFORE INSERT OR UPDATE ON app.payroll_items
  FOR EACH ROW EXECUTE FUNCTION app.trg_payroll_item_guard();

-- Every step: actor, event, time, reference (spec ch. 14).
CREATE TABLE app.payroll_events (
  id               bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch_id         uuid        NOT NULL REFERENCES app.payroll_batches (id),
  version_id       uuid        REFERENCES app.payroll_batch_versions (id),
  item_id          uuid        REFERENCES app.payroll_items (id),
  event            text        NOT NULL CHECK (event ~ '^[A-Z_]{3,64}$'),
  actor_user_id    uuid,
  correlation_id   text,
  reference        text,
  at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payroll_events_batch_idx ON app.payroll_events (batch_id, id);
CREATE TRIGGER payroll_events_append_only BEFORE UPDATE OR DELETE ON app.payroll_events
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

-- ---------------------------------------------------------------------------------------------
-- 5. Single-use proofs: the approver's PIN, then the passkey of the approver's portal session
--    over a challenge bound to one line and its hash.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.payroll_proofs (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id            uuid        NOT NULL REFERENCES app.payroll_items (id),
  user_id            uuid        NOT NULL REFERENCES app.users (id),
  session_id         uuid        NOT NULL REFERENCES app.sessions (id),
  credential_id      uuid        NOT NULL REFERENCES app.device_credentials (id),
  item_hash          text        NOT NULL,
  pin_token_hash     text        NOT NULL UNIQUE,
  pin_version        integer     NOT NULL,
  challenge          text        NOT NULL UNIQUE,
  expires_at         timestamptz NOT NULL,
  consumed_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payroll_proofs_item_idx ON app.payroll_proofs (item_id);

-- ---------------------------------------------------------------------------------------------
-- Privileges (no DELETE).
-- ---------------------------------------------------------------------------------------------
REVOKE ALL ON app.funding_requests, app.payroll_batches, app.payroll_batch_versions,
  app.payroll_items, app.payroll_events, app.payroll_proofs FROM PUBLIC;
REVOKE ALL ON FUNCTION app.trg_funding_request_guard(), app.trg_payroll_batch_guard(),
  app.trg_payroll_version_guard(), app.trg_payroll_item_guard() FROM PUBLIC;
GRANT SELECT, INSERT ON app.payroll_events TO aurelius_app;
GRANT SELECT, INSERT, UPDATE ON app.funding_requests, app.payroll_batches,
  app.payroll_batch_versions, app.payroll_items, app.payroll_proofs TO aurelius_app;
