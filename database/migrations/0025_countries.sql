-- Countries, currencies and time zones are configuration (ADR-0026, step 2).
--   1. app.countries: where accounts and organizations may be opened, with the currency of the
--      account and the time zone of its business day. Changed only by the schema owner (a
--      reviewed migration, like the feature flags), never by the application role. Adding a
--      country adds no fee, tax, limit or KYC value: without approved rules an operation there
--      answers PRICING_NOT_CONFIGURED (CLAUDE.md money rule 7).
--   2. app.platform_settings: the operating entity's home country and accounting time zone
--      (journal business date, daily ledger check, dashboard and revenue days).
--   3. Customer-facing periods follow the account's country: payment limits (day, month), agent
--      point limits, tontine rounds (a group takes its creator's country).
--   4. Every country column references app.countries.
-- Seed: Cameroon only, XAF, Africa/Douala, as before. PLACEHOLDER until DEC-20.

-- ---------------------------------------------------------------------------------------------
-- 1. Countries
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.countries (
  code             char(2)     PRIMARY KEY CHECK (code ~ '^[A-Z]{2}$'),
  currency         char(3)     NOT NULL REFERENCES ledger.currencies (code),
  time_zone        text        NOT NULL,
  opening_enabled  boolean     NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- A time zone must be one PostgreSQL knows (IANA name), or the business day would be wrong.
CREATE FUNCTION app.trg_time_zone_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_tz text := to_jsonb(NEW) ->> TG_ARGV[0];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name = v_tz)
     OR v_tz !~ '^[A-Za-z]+(/[A-Za-z0-9_+-]+)+$' THEN
    RAISE EXCEPTION 'INVALID_TIME_ZONE: % is not an IANA time zone', v_tz USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER countries_time_zone_check BEFORE INSERT OR UPDATE ON app.countries
  FOR EACH ROW EXECUTE FUNCTION app.trg_time_zone_check('time_zone');

INSERT INTO app.countries (code, currency, time_zone, opening_enabled)
VALUES ('CM', 'XAF', 'Africa/Douala', true);

GRANT SELECT ON app.countries TO aurelius_app;

-- ---------------------------------------------------------------------------------------------
-- 2. Platform settings (one row)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.platform_settings (
  singleton             boolean     PRIMARY KEY DEFAULT true CHECK (singleton),
  home_country          char(2)     NOT NULL REFERENCES app.countries (code),
  accounting_time_zone  text        NOT NULL,
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER platform_settings_time_zone_check BEFORE INSERT OR UPDATE ON app.platform_settings
  FOR EACH ROW EXECUTE FUNCTION app.trg_time_zone_check('accounting_time_zone');

INSERT INTO app.platform_settings (home_country, accounting_time_zone) VALUES ('CM', 'Africa/Douala');

GRANT SELECT ON app.platform_settings TO aurelius_app;

CREATE FUNCTION app.accounting_time_zone() RETURNS text
LANGUAGE sql STABLE SET search_path = app, pg_temp AS $$
  SELECT accounting_time_zone FROM app.platform_settings
$$;

CREATE FUNCTION app.country_time_zone(p_country char(2)) RETURNS text
LANGUAGE plpgsql STABLE SET search_path = app, pg_temp AS $$
DECLARE
  v_tz text;
BEGIN
  SELECT time_zone INTO v_tz FROM app.countries WHERE code = p_country;
  IF v_tz IS NULL THEN
    RAISE EXCEPTION 'COUNTRY_NOT_CONFIGURED: %', p_country USING ERRCODE = '22023';
  END IF;
  RETURN v_tz;
END
$$;

-- The time zone of a payment account's business day (its country's).
CREATE FUNCTION app.account_time_zone(p_payment_account_id uuid) RETURNS text
LANGUAGE sql STABLE SET search_path = app, pg_temp AS $$
  SELECT app.country_time_zone(country) FROM app.payment_accounts WHERE id = p_payment_account_id
$$;

GRANT EXECUTE ON FUNCTION app.accounting_time_zone(), app.country_time_zone(char),
  app.account_time_zone(uuid) TO aurelius_app;

-- ---------------------------------------------------------------------------------------------
-- 3. Country columns reference the countries table
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.users ADD CONSTRAINT users_country_fk
  FOREIGN KEY (country) REFERENCES app.countries (code);
ALTER TABLE app.payment_accounts ADD CONSTRAINT payment_accounts_country_fk
  FOREIGN KEY (country) REFERENCES app.countries (code);
ALTER TABLE app.organizations ADD CONSTRAINT organizations_country_fk
  FOREIGN KEY (country) REFERENCES app.countries (code);
ALTER TABLE app.fee_rules ADD CONSTRAINT fee_rules_country_fk
  FOREIGN KEY (country) REFERENCES app.countries (code);
ALTER TABLE app.tax_rules ADD CONSTRAINT tax_rules_jurisdiction_fk
  FOREIGN KEY (jurisdiction) REFERENCES app.countries (code);

-- ---------------------------------------------------------------------------------------------
-- 4. Tontines: a group's dates are business dates of its country
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.groups ADD COLUMN country char(2) REFERENCES app.countries (code);
UPDATE app.groups g SET country = (SELECT u.country FROM app.users u WHERE u.id = g.created_by);
ALTER TABLE app.groups ALTER COLUMN country SET NOT NULL;

CREATE FUNCTION app.group_today(p_group_id uuid) RETURNS date
LANGUAGE sql STABLE SET search_path = app, pg_temp AS $$
  SELECT (now() AT TIME ZONE app.country_time_zone(country))::date
    FROM app.groups WHERE id = p_group_id
$$;
GRANT EXECUTE ON FUNCTION app.group_today(uuid) TO aurelius_app;

CREATE OR REPLACE FUNCTION app.trg_contribution_order_completed() RETURNS trigger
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
     OR v_c.opens_on > app.group_today(v_c.group_id) THEN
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

CREATE OR REPLACE FUNCTION app.run_group_schedules(p_reminder_days integer) RETURNS TABLE (called integer, reminded integer, late integer)
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF p_reminder_days IS NULL OR p_reminder_days < 0 OR p_reminder_days > 30 THEN
    RAISE EXCEPTION 'INVALID_ARGUMENT: reminder days between 0 and 30' USING ERRCODE = '22023';
  END IF;
  WITH due AS (
    SELECT c.id, m.user_id, c.group_id FROM app.contributions c
      JOIN app.contribution_schedules s ON s.id = c.schedule_id
      JOIN app.group_memberships m ON m.id = c.membership_id
     WHERE c.status = 'DUE' AND s.opens_on <= app.group_today(c.group_id)),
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
     WHERE c.status = 'DUE' AND s.opens_on <= app.group_today(c.group_id) AND s.due_on - p_reminder_days <= app.group_today(c.group_id)),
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
     WHERE s.id = c.schedule_id AND c.status = 'DUE' AND s.due_on < app.group_today(c.group_id)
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
