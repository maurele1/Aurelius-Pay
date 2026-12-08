-- Ways to fund an account from outside, per country (spec ch. 12, ADR-0028). Step 1 of the diaspora
-- plan: the base only. Nothing is collected and nothing is credited by this migration.
--   * A funding method is MTN MoMo, Orange Money, a card (Visa, Mastercard, Apple Pay, Google Pay)
--     or a licensed transfer partner of a corridor. Each country lists the methods it may offer,
--     the connector built in the code that serves it (only SIMULATED today) and whether it is open.
--   * Every method starts closed. Opening, closing or changing one is a FUNDING_METHOD_CHANGE
--     two-person request: prepared by COMPLIANCE, approved by FINANCE, never by the initiator.
--     The database refuses any other change by the application role and checks that the row is
--     exactly what was approved.
--   * Provider keys are never stored here: they live in the secret manager (spec ch. 19).
--   * Three new circuits for the emergency stop: mobile money top-up, card top-up, inbound transfer.
--   * Every change is kept in an append-only history written by the database.

CREATE TABLE app.funding_methods (
  country            char(2)     NOT NULL REFERENCES app.countries (code),
  method             text        NOT NULL CHECK (method IN ('MTN_MOMO', 'ORANGE_MONEY', 'CARD',
                                                            'CORRIDOR_PARTNER')),
  -- A connector built in the code; choosing one in the portal integrates nothing new.
  connector          text        NOT NULL DEFAULT 'SIMULATED'
                                 CHECK (connector ~ '^[A-Z][A-Z0-9_]{2,39}$'),
  -- The provider's name as shown to staff (for example the aggregator chosen under DEC-11).
  provider_name      text        CHECK (provider_name IS NULL OR length(provider_name) BETWEEN 2 AND 120),
  enabled            boolean     NOT NULL DEFAULT false,
  change_request_id  uuid        REFERENCES app.ops_requests (id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (country, method)
);

CREATE TABLE app.funding_method_events (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  country     char(2)     NOT NULL,
  method      text        NOT NULL,
  action      text        NOT NULL CHECK (action IN ('ADDED', 'CHANGED')),
  settings    jsonb       NOT NULL,
  request_id  uuid        UNIQUE REFERENCES app.ops_requests (id),
  at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (country, method) REFERENCES app.funding_methods (country, method)
);
CREATE INDEX funding_method_events_idx ON app.funding_method_events (country, method, at DESC);
CREATE TRIGGER funding_method_events_append_only BEFORE UPDATE OR DELETE ON app.funding_method_events
  FOR EACH ROW EXECUTE FUNCTION ledger.trg_append_only();

-- ---------------------------------------------------------------------------------------------
-- 1. The request kind
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.ops_requests DROP CONSTRAINT ops_requests_kind_check;
ALTER TABLE app.ops_requests ADD CONSTRAINT ops_requests_kind_check CHECK (kind IN (
  'STAFF_ENROLLMENT', 'ROLE_GRANT', 'ROLE_REVOKE', 'STAFF_SUSPEND', 'RECOVERY_APPROVAL', 'DISPUTE_CREDIT',
  'FEE_RULE_CHANGE', 'TAX_RULE_CHANGE', 'ADJUSTMENT', 'RECONCILIATION_CLOSE', 'CIRCUIT_REOPEN',
  'COUNTRY_CHANGE', 'FUNDING_METHOD_CHANGE'));
ALTER TABLE app.ops_requests ADD CONSTRAINT ops_requests_funding_method CHECK (
  kind <> 'FUNDING_METHOD_CHANGE' OR (payload ? 'country' AND payload ? 'method'));
CREATE UNIQUE INDEX ops_requests_one_pending_funding_method
  ON app.ops_requests ((payload ->> 'country'), (payload ->> 'method'))
  WHERE kind = 'FUNDING_METHOD_CHANGE' AND status = 'PENDING';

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
    WHEN 'COUNTRY_CHANGE' THEN 'FINANCE'
    WHEN 'FUNDING_METHOD_CHANGE' THEN 'FINANCE'
  END
$$;

CREATE OR REPLACE FUNCTION app.ops_request_initiator_role(p_kind text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_kind
    WHEN 'RECOVERY_APPROVAL' THEN 'SUPPORT'
    WHEN 'DISPUTE_CREDIT' THEN 'SUPPORT'
    WHEN 'TAX_RULE_CHANGE' THEN 'FINANCE'
    WHEN 'CIRCUIT_REOPEN' THEN 'FINANCE'
    WHEN 'COUNTRY_CHANGE' THEN 'COMPLIANCE'
    WHEN 'FUNDING_METHOD_CHANGE' THEN 'COMPLIANCE'
    ELSE app.ops_request_role(p_kind)
  END
$$;

-- ---------------------------------------------------------------------------------------------
-- 2. What the application role may change, as the database allows it
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION app.trg_funding_method_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_req app.ops_requests;
  v_row jsonb;
  v_key text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'FUNDING_METHOD_IMMUTABLE: a funding method is never removed; close it instead'
      USING ERRCODE = 'AP017';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.country <> OLD.country OR NEW.method <> OLD.method) THEN
    RAISE EXCEPTION 'FUNDING_METHOD_IMMUTABLE: the country and method never change'
      USING ERRCODE = 'AP017';
  END IF;
  NEW.updated_at := now();
  -- Migrations (the schema owner) may seed a method, always closed; the API only applies requests.
  IF current_user <> 'aurelius_app' THEN
    RETURN NEW;
  END IF;
  SELECT * INTO v_req FROM app.ops_requests WHERE id = NEW.change_request_id;
  IF v_req.id IS NULL OR v_req.kind <> 'FUNDING_METHOD_CHANGE' OR v_req.status <> 'APPROVED'
     OR (TG_OP = 'UPDATE' AND NEW.change_request_id IS NOT DISTINCT FROM OLD.change_request_id) THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: a funding method changes only through an approved request'
      USING ERRCODE = 'AP017';
  END IF;
  v_row := to_jsonb(NEW);
  FOREACH v_key IN ARRAY ARRAY['country', 'method', 'connector', 'provider_name', 'enabled'] LOOP
    IF (v_row -> v_key) IS DISTINCT FROM (v_req.payload -> v_key) THEN
      RAISE EXCEPTION 'APPROVAL_MISMATCH: % differs from the approved request', v_key
        USING ERRCODE = 'AP017';
    END IF;
  END LOOP;
  RETURN NEW;
END
$$;
CREATE TRIGGER funding_methods_guard BEFORE INSERT OR UPDATE OR DELETE ON app.funding_methods
  FOR EACH ROW EXECUTE FUNCTION app.trg_funding_method_guard();

CREATE FUNCTION app.trg_funding_method_history() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
BEGIN
  INSERT INTO app.funding_method_events (country, method, action, settings, request_id)
  VALUES (NEW.country, NEW.method, CASE TG_OP WHEN 'INSERT' THEN 'ADDED' ELSE 'CHANGED' END,
          to_jsonb(NEW) - 'created_at' - 'updated_at' - 'change_request_id',
          NEW.change_request_id);
  RETURN NULL;
END
$$;
CREATE TRIGGER funding_methods_history AFTER INSERT OR UPDATE ON app.funding_methods
  FOR EACH ROW EXECUTE FUNCTION app.trg_funding_method_history();

-- Cameroon: the four methods of the plan, all SIMULATED and closed.
INSERT INTO app.funding_methods (country, method, connector, provider_name, enabled) VALUES
  ('CM', 'MTN_MOMO', 'SIMULATED', NULL, false),
  ('CM', 'ORANGE_MONEY', 'SIMULATED', NULL, false),
  ('CM', 'CARD', 'SIMULATED', NULL, false),
  ('CM', 'CORRIDOR_PARTNER', 'SIMULATED', NULL, false);

REVOKE ALL ON app.funding_methods, app.funding_method_events FROM PUBLIC;
GRANT SELECT ON app.funding_methods, app.funding_method_events TO aurelius_app;
GRANT INSERT (country, method, connector, provider_name, enabled, change_request_id)
  ON app.funding_methods TO aurelius_app;
GRANT UPDATE (connector, provider_name, enabled, change_request_id)
  ON app.funding_methods TO aurelius_app;
REVOKE ALL ON FUNCTION app.trg_funding_method_guard(), app.trg_funding_method_history() FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- 3. Three new circuits for the emergency stop (used from steps 2 to 4)
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.circuits DROP CONSTRAINT circuits_circuit_check;
ALTER TABLE app.circuits ADD CONSTRAINT circuits_circuit_check CHECK (circuit IN (
  'INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT', 'GROUP_CONTRIBUTION', 'REFUND',
  'CASH_DEPOSIT', 'CASH_WITHDRAWAL', 'PAYROLL', 'MOBILE_MONEY_TOPUP', 'CARD_TOPUP',
  'INBOUND_TRANSFER'));
-- The guard refuses new circuits to everyone, so the migration lifts it for this insert only.
ALTER TABLE app.circuits DISABLE TRIGGER circuits_guard;
INSERT INTO app.circuits (circuit) VALUES
  ('MOBILE_MONEY_TOPUP'), ('CARD_TOPUP'), ('INBOUND_TRANSFER');
ALTER TABLE app.circuits ENABLE TRIGGER circuits_guard;
