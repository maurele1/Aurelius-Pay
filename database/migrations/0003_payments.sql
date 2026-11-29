-- 0003_payments.sql — Quotes, fees, taxes, payment orders, authorization proofs, idempotency,
-- limits, risk decisions and the outbox (spec ch. 7, 13, 14, 16, 17, 18).
--
-- Guarantees enforced here, not only in application code:
--   * fee and tax rules are read-only for the application role; a rule is active only once a second
--     person approved it, and its computed fields can never change after creation;
--   * a quote's total always equals principal + fee + taxes;
--   * a payment order only moves along the transitions of spec ch. 14 (trigger); its amounts and
--     parties are immutable; one order per quote;
--   * authorization proofs (PIN tokens, passkey challenges) are single use;
--   * order events, risk decisions and rule history are append-only;
--   * the application role has no DELETE anywhere.

-- ---------------------------------------------------------------------------------------------
-- Pricing rules (spec ch. 13). Inserted by the schema owner (migration, seed, or the Phase 8
-- back office), never by the API. Amounts in minor units; rates in basis points (1/10 000).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.fee_rules (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_code        text        NOT NULL CHECK (rule_code ~ '^[A-Z0-9_]{3,64}$'),
  version          integer     NOT NULL CHECK (version >= 1),
  operation_type   text        NOT NULL CHECK (operation_type IN ('INTERNAL_TRANSFER')),
  country          char(2)     NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  currency         char(3)     NOT NULL REFERENCES ledger.currencies (code),
  channel          text        NOT NULL DEFAULT 'APP' CHECK (channel IN ('APP')),
  -- Amount band: min_amount_minor <= principal < max_amount_minor (NULL = no upper bound).
  min_amount_minor bigint      NOT NULL DEFAULT 1 CHECK (min_amount_minor >= 1),
  max_amount_minor bigint      CHECK (max_amount_minor IS NULL OR max_amount_minor > min_amount_minor),
  fixed_minor      bigint      NOT NULL DEFAULT 0 CHECK (fixed_minor >= 0),
  rate_bp          integer     NOT NULL DEFAULT 0 CHECK (rate_bp BETWEEN 0 AND 10000),
  floor_minor      bigint      NOT NULL DEFAULT 0 CHECK (floor_minor >= 0),
  cap_minor        bigint      CHECK (cap_minor IS NULL OR cap_minor >= floor_minor),
  rounding         text        NOT NULL CHECK (rounding IN ('DOWN', 'UP', 'HALF_UP')),
  effective_from   timestamptz NOT NULL,
  effective_to     timestamptz CHECK (effective_to IS NULL OR effective_to > effective_from),
  -- Fictional values for development and tests; ignored and refused when APP_ENV=production.
  placeholder      boolean     NOT NULL,
  justification    text        NOT NULL CHECK (length(justification) BETWEEN 1 AND 500),
  prepared_by      text        NOT NULL CHECK (length(prepared_by) BETWEEN 1 AND 128),
  approved_by      text        CHECK (approved_by IS NULL OR length(approved_by) BETWEEN 1 AND 128),
  approved_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (rule_code, version),
  CONSTRAINT fee_rule_two_person CHECK (approved_by IS NULL OR approved_by <> prepared_by),
  CHECK ((approved_by IS NULL) = (approved_at IS NULL))
);

CREATE TABLE app.tax_rules (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tax_code         text        NOT NULL CHECK (tax_code ~ '^[A-Z0-9_]{3,64}$'),
  version          integer     NOT NULL CHECK (version >= 1),
  jurisdiction     char(2)     NOT NULL CHECK (jurisdiction ~ '^[A-Z]{2}$'),
  operation_type   text        NOT NULL CHECK (operation_type IN ('INTERNAL_TRANSFER')),
  currency         char(3)     NOT NULL REFERENCES ledger.currencies (code),
  legal_basis      text        NOT NULL CHECK (length(legal_basis) BETWEEN 1 AND 500),
  -- Only taxes owed by the payer and collected by AURELIUS are supported for now.
  liable_party     text        NOT NULL CHECK (liable_party IN ('PAYER')),
  collector        text        NOT NULL CHECK (collector ~ '^[A-Z0-9_]{2,64}$'),
  base             text        NOT NULL CHECK (base IN ('PRINCIPAL', 'FEE')),
  fixed_minor      bigint      NOT NULL DEFAULT 0 CHECK (fixed_minor >= 0),
  rate_bp          integer     NOT NULL DEFAULT 0 CHECK (rate_bp BETWEEN 0 AND 10000),
  -- The tax applies only when its base is at least threshold_minor.
  threshold_minor  bigint      NOT NULL DEFAULT 0 CHECK (threshold_minor >= 0),
  cap_minor        bigint      CHECK (cap_minor IS NULL OR cap_minor >= 0),
  rounding         text        NOT NULL CHECK (rounding IN ('DOWN', 'UP', 'HALF_UP')),
  effective_from   timestamptz NOT NULL,
  effective_to     timestamptz CHECK (effective_to IS NULL OR effective_to > effective_from),
  placeholder      boolean     NOT NULL,
  prepared_by      text        NOT NULL CHECK (length(prepared_by) BETWEEN 1 AND 128),
  approved_by      text        CHECK (approved_by IS NULL OR length(approved_by) BETWEEN 1 AND 128),
  approved_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tax_code, version),
  CONSTRAINT tax_rule_two_person CHECK (approved_by IS NULL OR approved_by <> prepared_by),
  CHECK ((approved_by IS NULL) = (approved_at IS NULL))
);

-- A rule's computation never changes after creation; only its approval (once) and its end date
-- (never into the past, so executed operations keep the rule they used) may be set.
CREATE FUNCTION app.trg_pricing_rule_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_old jsonb := to_jsonb(OLD) - 'approved_by' - 'approved_at' - 'effective_to';
  v_new jsonb := to_jsonb(NEW) - 'approved_by' - 'approved_at' - 'effective_to';
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'APPEND_ONLY: pricing rules are never deleted' USING ERRCODE = 'AP006';
  END IF;
  IF v_old <> v_new THEN
    RAISE EXCEPTION 'PRICING_RULE_IMMUTABLE: create a new version instead' USING ERRCODE = 'AP006';
  END IF;
  IF OLD.approved_by IS NOT NULL AND
     (NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at) THEN
    RAISE EXCEPTION 'PRICING_RULE_IMMUTABLE: approval cannot change' USING ERRCODE = 'AP006';
  END IF;
  IF NEW.effective_to IS DISTINCT FROM OLD.effective_to THEN
    IF OLD.effective_to IS NOT NULL AND OLD.effective_to <= now() THEN
      RAISE EXCEPTION 'PRICING_RULE_IMMUTABLE: rule already ended' USING ERRCODE = 'AP006';
    END IF;
    IF NEW.effective_to IS NULL OR NEW.effective_to < now() THEN
      RAISE EXCEPTION 'PRICING_RULE_IMMUTABLE: no retroactive end date' USING ERRCODE = 'AP006';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER fee_rules_guard BEFORE UPDATE OR DELETE ON app.fee_rules
  FOR EACH ROW EXECUTE FUNCTION app.trg_pricing_rule_guard();
CREATE TRIGGER tax_rules_guard BEFORE UPDATE OR DELETE ON app.tax_rules
  FOR EACH ROW EXECUTE FUNCTION app.trg_pricing_rule_guard();

-- ---------------------------------------------------------------------------------------------
-- Beneficiary lookups (spec ch. 7 "Préparation"): the verified name the payer saw.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.beneficiary_lookups (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  requester_user_id  uuid        NOT NULL REFERENCES app.users (id),
  -- NULL when the lookup found nothing usable (kept for rate limiting).
  payee_account_id   uuid        REFERENCES app.payment_accounts (id),
  display_name       text,
  masked_number      text,
  expires_at         timestamptz NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((payee_account_id IS NULL) = (display_name IS NULL))
);
CREATE INDEX beneficiary_lookups_requester_idx ON app.beneficiary_lookups (requester_user_id, created_at);

-- ---------------------------------------------------------------------------------------------
-- Quotes (spec ch. 7 "Devis", ch. 13 "Chaque devis conserve la version du barème").
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.payment_quotes (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 uuid        NOT NULL REFERENCES app.users (id),
  operation_type          text        NOT NULL CHECK (operation_type IN ('INTERNAL_TRANSFER')),
  payer_account_id        uuid        NOT NULL REFERENCES app.payment_accounts (id),
  payee_account_id        uuid        NOT NULL REFERENCES app.payment_accounts (id),
  beneficiary_lookup_id   uuid        NOT NULL REFERENCES app.beneficiary_lookups (id),
  currency                char(3)     NOT NULL REFERENCES ledger.currencies (code),
  principal_minor         bigint      NOT NULL CHECK (principal_minor > 0),
  fee_minor               bigint      NOT NULL CHECK (fee_minor >= 0),
  tax_total_minor         bigint      NOT NULL CHECK (tax_total_minor >= 0),
  total_debit_minor       bigint      NOT NULL,
  recipient_credit_minor  bigint      NOT NULL,
  fee_rule_id             uuid        NOT NULL REFERENCES app.fee_rules (id),
  -- [{tax_rule_id, tax_code, version, collector, base, amount_minor}] in a stable order.
  taxes                   jsonb       NOT NULL,
  placeholder_pricing     boolean     NOT NULL,
  quote_hash              text        NOT NULL CHECK (quote_hash ~ '^[0-9a-f]{64}$'),
  expires_at              timestamptz NOT NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  CHECK (payer_account_id <> payee_account_id),
  CHECK (total_debit_minor = principal_minor + fee_minor + tax_total_minor),
  CHECK (recipient_credit_minor = principal_minor),
  CHECK (jsonb_typeof(taxes) = 'array')
);
CREATE TRIGGER payment_quotes_append_only BEFORE UPDATE OR DELETE ON app.payment_quotes
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

-- ---------------------------------------------------------------------------------------------
-- Payment orders (spec ch. 14).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.payment_orders (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 uuid        NOT NULL REFERENCES app.users (id),
  quote_id                uuid        NOT NULL UNIQUE REFERENCES app.payment_quotes (id),
  operation_type          text        NOT NULL,
  payer_account_id        uuid        NOT NULL REFERENCES app.payment_accounts (id),
  payee_account_id        uuid        NOT NULL REFERENCES app.payment_accounts (id),
  currency                char(3)     NOT NULL,
  principal_minor         bigint      NOT NULL CHECK (principal_minor > 0),
  fee_minor               bigint      NOT NULL CHECK (fee_minor >= 0),
  tax_total_minor         bigint      NOT NULL CHECK (tax_total_minor >= 0),
  total_debit_minor       bigint      NOT NULL,
  status                  text        NOT NULL CHECK (status IN (
                            'AWAITING_AUTHORIZATION', 'AWAITING_REVIEW', 'AUTHORIZED', 'PROCESSING',
                            'COMPLETED', 'FAILED', 'CANCELLED', 'EXPIRED')),
  status_reason           text        CHECK (status_reason IS NULL OR status_reason ~ '^[A-Z_]{3,64}$'),
  risk_outcome            text        CHECK (risk_outcome IN ('ALLOW', 'STEP_UP', 'REVIEW', 'DENY')),
  hold_id                 uuid        REFERENCES ledger.funds_holds (id),
  journal_transaction_id  uuid        UNIQUE REFERENCES ledger.journal_transactions (id),
  authorized_at           timestamptz,
  completed_at            timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CHECK (total_debit_minor = principal_minor + fee_minor + tax_total_minor),
  CHECK ((status = 'COMPLETED') = (journal_transaction_id IS NOT NULL)),
  CHECK ((status = 'COMPLETED') = (completed_at IS NOT NULL))
);
CREATE INDEX payment_orders_user_idx ON app.payment_orders (user_id, created_at DESC, id DESC);
CREATE INDEX payment_orders_payer_completed_idx
  ON app.payment_orders (payer_account_id, completed_at) WHERE status = 'COMPLETED';

-- Explicit transitions only (spec ch. 14: no jump from DRAFT to COMPLETED). Orders are created
-- from a valid quote, so they start at AWAITING_AUTHORIZATION.
CREATE FUNCTION app.trg_payment_order_guard() RETURNS trigger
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
    WHEN 'AUTHORIZED'             THEN NEW.status IN ('PROCESSING', 'CANCELLED', 'EXPIRED')
    WHEN 'PROCESSING'             THEN NEW.status IN ('COMPLETED', 'FAILED')
    ELSE false
  END;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: % -> %', OLD.status, NEW.status USING ERRCODE = 'AP007';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER payment_orders_guard BEFORE INSERT OR UPDATE ON app.payment_orders
  FOR EACH ROW EXECUTE FUNCTION app.trg_payment_order_guard();

-- Every transition: actor, event, time, reference (spec ch. 14).
CREATE TABLE app.payment_order_events (
  id               bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id         uuid        NOT NULL REFERENCES app.payment_orders (id),
  from_status      text,
  to_status        text        NOT NULL,
  event            text        NOT NULL CHECK (event ~ '^[A-Z_]{3,64}$'),
  actor_user_id    uuid,
  correlation_id   text,
  reference        text,
  at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payment_order_events_order_idx ON app.payment_order_events (order_id, id);
CREATE TRIGGER payment_order_events_append_only BEFORE UPDATE OR DELETE ON app.payment_order_events
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

-- ---------------------------------------------------------------------------------------------
-- Authorization proofs (spec ch. 6, 18): a PIN verification token and a passkey challenge,
-- created together, bound to one order, one quote hash, one session and one device.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.transaction_proofs (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id           uuid        NOT NULL REFERENCES app.payment_orders (id),
  user_id            uuid        NOT NULL REFERENCES app.users (id),
  session_id         uuid        NOT NULL REFERENCES app.sessions (id),
  credential_id      uuid        NOT NULL REFERENCES app.device_credentials (id),
  quote_hash         text        NOT NULL,
  pin_token_hash     text        NOT NULL UNIQUE,
  pin_version        integer     NOT NULL,
  -- WebAuthn challenge = SHA-256 over order, quote hash and a random nonce (see ADR-0003).
  challenge          text        NOT NULL UNIQUE,
  expires_at         timestamptz NOT NULL,
  consumed_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX transaction_proofs_order_idx ON app.transaction_proofs (order_id);

-- ---------------------------------------------------------------------------------------------
-- Idempotency (spec ch. 14, 18): key bound to the actor, the route and the body fingerprint.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.idempotency_keys (
  user_id          uuid        NOT NULL REFERENCES app.users (id),
  route            text        NOT NULL CHECK (length(route) BETWEEN 1 AND 128),
  key              text        NOT NULL CHECK (key ~ '^[A-Za-z0-9_-]{16,128}$'),
  request_hash     text        NOT NULL,
  status           text        NOT NULL CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'FAILED')),
  response_status  smallint,
  response_body    jsonb,
  locked_until     timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, route, key),
  CHECK ((status = 'COMPLETED') = (response_status IS NOT NULL AND response_body IS NOT NULL))
);

-- ---------------------------------------------------------------------------------------------
-- Cumulative limits (spec ch. 7, DEC-07): consumed in the debit's transaction, never negative.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.limit_counters (
  payment_account_id  uuid        NOT NULL REFERENCES app.payment_accounts (id),
  period_kind         text        NOT NULL CHECK (period_kind IN ('DAY', 'MONTH')),
  period_start        date        NOT NULL,
  used_minor          bigint      NOT NULL CHECK (used_minor >= 0),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (payment_account_id, period_kind, period_start)
);

-- ---------------------------------------------------------------------------------------------
-- Risk decisions (spec ch. 16): signals and policy version kept with the order.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.risk_decisions (
  id               bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id         uuid        NOT NULL REFERENCES app.payment_orders (id),
  outcome          text        NOT NULL CHECK (outcome IN ('ALLOW', 'STEP_UP', 'REVIEW', 'DENY')),
  policy_version   text        NOT NULL,
  reasons          text[]      NOT NULL,
  signals          jsonb       NOT NULL,
  at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX risk_decisions_order_idx ON app.risk_decisions (order_id);
CREATE TRIGGER risk_decisions_append_only BEFORE UPDATE OR DELETE ON app.risk_decisions
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

-- ---------------------------------------------------------------------------------------------
-- Outbox (spec ch. 19): written in the same transaction as the business change; workers deliver.
-- Payloads carry identifiers only, never amounts, names, PINs or tokens.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.outbox_events (
  id               bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  topic            text        NOT NULL CHECK (topic ~ '^[a-z_]+\.[a-z_]+$'),
  aggregate_type   text        NOT NULL,
  aggregate_id     text        NOT NULL,
  -- Same (topic, dedupe_key) is published once, even if the business step is retried.
  dedupe_key       text        NOT NULL,
  payload          jsonb       NOT NULL,
  available_at     timestamptz NOT NULL DEFAULT now(),
  attempts         integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error       text        CHECK (last_error IS NULL OR length(last_error) <= 200),
  processed_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (topic, dedupe_key)
);
CREATE INDEX outbox_events_pending_idx ON app.outbox_events (available_at, id) WHERE processed_at IS NULL;

-- ---------------------------------------------------------------------------------------------
-- Privileges. Pricing rules: read-only for the API. No DELETE anywhere.
-- ---------------------------------------------------------------------------------------------
REVOKE ALL ON app.fee_rules, app.tax_rules, app.beneficiary_lookups, app.payment_quotes,
  app.payment_orders, app.payment_order_events, app.transaction_proofs, app.idempotency_keys,
  app.limit_counters, app.risk_decisions, app.outbox_events FROM PUBLIC;
REVOKE ALL ON FUNCTION app.trg_pricing_rule_guard(), app.trg_payment_order_guard() FROM PUBLIC;
GRANT SELECT ON app.fee_rules, app.tax_rules TO aurelius_app;
GRANT SELECT, INSERT ON app.beneficiary_lookups, app.payment_quotes, app.payment_order_events,
  app.risk_decisions TO aurelius_app;
GRANT SELECT, INSERT, UPDATE ON app.payment_orders, app.transaction_proofs, app.idempotency_keys,
  app.limit_counters, app.outbox_events TO aurelius_app;
