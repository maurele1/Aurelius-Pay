-- Countries managed from the operations portal (ADR-0027). For each country: whether accounts can
-- be opened, its partner bank, its public domain and where its data is hosted.
--   * A change is a COUNTRY_CHANGE two-person request: prepared by COMPLIANCE, approved by
--     FINANCE, never by the initiator (spec ch. 4). The database refuses any other change made by
--     the application role, and checks that the row is exactly what was approved.
--   * The code and the currency of a country never change once it exists (accounts use them).
--   * The partner bank names a bank connector built in the code (only SIMULATED today): choosing a
--     bank in the portal does not integrate a new bank.
--   * The domain and the hosting are recorded facts. Changing them in the portal moves nothing:
--     the mobile apps carry their verified domain from their build, and moving data is an
--     infrastructure operation.
--   * Every change is kept in an append-only history written by the database.

ALTER TABLE app.countries
  ADD COLUMN partner_bank       text NOT NULL DEFAULT 'SIMULATED'
                                CHECK (partner_bank ~ '^[A-Z][A-Z0-9_]{2,39}$'),
  ADD COLUMN partner_bank_name  text CHECK (partner_bank_name IS NULL OR length(partner_bank_name) BETWEEN 2 AND 120),
  ADD COLUMN link_domain        text CHECK (link_domain IS NULL OR
                                  link_domain ~ '^(?=.{4,253}$)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$'),
  ADD COLUMN hosting_provider   text CHECK (hosting_provider IS NULL OR length(hosting_provider) BETWEEN 2 AND 80),
  ADD COLUMN hosting_region     text CHECK (hosting_region IS NULL OR length(hosting_region) BETWEEN 2 AND 80),
  ADD COLUMN change_request_id  uuid REFERENCES app.ops_requests (id);

CREATE TABLE app.country_events (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  code        char(2)     NOT NULL REFERENCES app.countries (code),
  action      text        NOT NULL CHECK (action IN ('ADDED', 'CHANGED')),
  settings    jsonb       NOT NULL,
  request_id  uuid        UNIQUE REFERENCES app.ops_requests (id),
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX country_events_code_idx ON app.country_events (code, at DESC);
CREATE TRIGGER country_events_append_only BEFORE UPDATE OR DELETE ON app.country_events
  FOR EACH ROW EXECUTE FUNCTION ledger.trg_append_only();

-- ---------------------------------------------------------------------------------------------
-- 1. The request kind
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.ops_requests DROP CONSTRAINT ops_requests_kind_check;
ALTER TABLE app.ops_requests ADD CONSTRAINT ops_requests_kind_check CHECK (kind IN (
  'STAFF_ENROLLMENT', 'ROLE_GRANT', 'ROLE_REVOKE', 'STAFF_SUSPEND', 'RECOVERY_APPROVAL', 'DISPUTE_CREDIT',
  'FEE_RULE_CHANGE', 'TAX_RULE_CHANGE', 'ADJUSTMENT', 'RECONCILIATION_CLOSE', 'CIRCUIT_REOPEN',
  'COUNTRY_CHANGE'));
ALTER TABLE app.ops_requests ADD CONSTRAINT ops_requests_country CHECK (
  kind <> 'COUNTRY_CHANGE' OR payload ? 'code');
CREATE UNIQUE INDEX ops_requests_one_pending_country ON app.ops_requests ((payload ->> 'code'))
  WHERE kind = 'COUNTRY_CHANGE' AND status = 'PENDING';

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
  END
$$;

CREATE OR REPLACE FUNCTION app.ops_request_initiator_role(p_kind text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_kind
    WHEN 'RECOVERY_APPROVAL' THEN 'SUPPORT'
    WHEN 'DISPUTE_CREDIT' THEN 'SUPPORT'
    WHEN 'TAX_RULE_CHANGE' THEN 'FINANCE'
    WHEN 'CIRCUIT_REOPEN' THEN 'FINANCE'
    WHEN 'COUNTRY_CHANGE' THEN 'COMPLIANCE'
    ELSE app.ops_request_role(p_kind)
  END
$$;

-- ---------------------------------------------------------------------------------------------
-- 2. What the application role may change, as the database allows it
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION app.trg_country_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_req app.ops_requests;
  v_row jsonb;
  v_key text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'COUNTRY_IMMUTABLE: a country is never removed; close its opening instead'
      USING ERRCODE = 'AP017';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.code <> OLD.code OR NEW.currency <> OLD.currency) THEN
    RAISE EXCEPTION 'COUNTRY_IMMUTABLE: the code and currency of a country never change'
      USING ERRCODE = 'AP017';
  END IF;
  NEW.updated_at := now();
  -- Migrations (the schema owner) may seed or correct a country; the API only applies requests.
  IF current_user <> 'aurelius_app' THEN
    RETURN NEW;
  END IF;
  SELECT * INTO v_req FROM app.ops_requests WHERE id = NEW.change_request_id;
  IF v_req.id IS NULL OR v_req.kind <> 'COUNTRY_CHANGE' OR v_req.status <> 'APPROVED'
     OR (TG_OP = 'UPDATE' AND NEW.change_request_id IS NOT DISTINCT FROM OLD.change_request_id) THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: a country changes only through an approved request'
      USING ERRCODE = 'AP017';
  END IF;
  -- The row must be exactly what was approved.
  v_row := to_jsonb(NEW);
  FOREACH v_key IN ARRAY ARRAY['code', 'currency', 'time_zone', 'opening_enabled', 'partner_bank',
                                'partner_bank_name', 'link_domain', 'hosting_provider', 'hosting_region']
  LOOP
    IF (v_row -> v_key) IS DISTINCT FROM (v_req.payload -> v_key) THEN
      RAISE EXCEPTION 'APPROVAL_MISMATCH: % differs from the approved request', v_key
        USING ERRCODE = 'AP017';
    END IF;
  END LOOP;
  RETURN NEW;
END
$$;
CREATE TRIGGER countries_guard BEFORE INSERT OR UPDATE OR DELETE ON app.countries
  FOR EACH ROW EXECUTE FUNCTION app.trg_country_guard();

-- The history is written by the database itself; the application role cannot write it.
CREATE FUNCTION app.trg_country_history() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
BEGIN
  INSERT INTO app.country_events (code, action, settings, request_id)
  VALUES (NEW.code, CASE TG_OP WHEN 'INSERT' THEN 'ADDED' ELSE 'CHANGED' END,
          to_jsonb(NEW) - 'created_at' - 'updated_at' - 'change_request_id',
          NEW.change_request_id);
  RETURN NULL;
END
$$;
CREATE TRIGGER countries_history AFTER INSERT OR UPDATE ON app.countries
  FOR EACH ROW EXECUTE FUNCTION app.trg_country_history();

-- The countries that exist before this migration get their first history row.
INSERT INTO app.country_events (code, action, settings)
SELECT code, 'ADDED', to_jsonb(c) - 'created_at' - 'updated_at' - 'change_request_id'
  FROM app.countries c;

REVOKE ALL ON app.country_events FROM PUBLIC;
GRANT SELECT ON app.country_events TO aurelius_app;
GRANT INSERT (code, currency, time_zone, opening_enabled, partner_bank, partner_bank_name,
              link_domain, hosting_provider, hosting_region, change_request_id)
  ON app.countries TO aurelius_app;
GRANT UPDATE (time_zone, opening_enabled, partner_bank, partner_bank_name, link_domain,
              hosting_provider, hosting_region, change_request_id)
  ON app.countries TO aurelius_app;
REVOKE ALL ON FUNCTION app.trg_country_guard(), app.trg_country_history() FROM PUBLIC;
