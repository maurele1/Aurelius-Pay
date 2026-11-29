-- 0001_ledger.sql — Double-entry ledger (spec ch. 15 and 17).
--
-- Guarantees enforced by PostgreSQL itself, not by application code:
--   * every journal transaction has >= 2 lines and debits = credits in its currency (deferred trigger);
--   * every line amount is a positive BIGINT in minor units, in the currency of both its account and
--     its transaction, within the same legal entity (composite foreign keys);
--   * journal rows can never be updated, deleted or truncated (triggers + no grants);
--   * holder balances (customers, businesses, agents, groups) can never go negative, and holds can
--     never exceed the posted balance (CHECK constraints on the balance projection);
--   * the balance projection is updated in the same transaction as the entries (trigger).
--
-- The application role `aurelius_app` can only SELECT and call the SECURITY DEFINER functions below.

CREATE SCHEMA ledger;

-- ---------------------------------------------------------------------------------------------
-- Application role. NOLOGIN: deployments grant it to a login user whose password lives in the
-- secret manager, never in this file.
-- ---------------------------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aurelius_app') THEN
    CREATE ROLE aurelius_app NOLOGIN;
  END IF;
END
$$;

REVOKE ALL ON SCHEMA ledger FROM PUBLIC;
GRANT USAGE ON SCHEMA ledger TO aurelius_app;

-- ---------------------------------------------------------------------------------------------
-- Currencies (ISO 4217 minor units). Only XAF for now; others arrive with DEC-11.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE ledger.currencies (
  code        char(3)  PRIMARY KEY CHECK (code ~ '^[A-Z]{3}$'),
  minor_unit  smallint NOT NULL CHECK (minor_unit BETWEEN 0 AND 4)
);
INSERT INTO ledger.currencies (code, minor_unit) VALUES ('XAF', 0);

-- ---------------------------------------------------------------------------------------------
-- Chart of accounts: the 11 families of spec ch. 15.
-- ---------------------------------------------------------------------------------------------
CREATE TYPE ledger.account_family AS ENUM (
  'PROTECTED_BANK_ASSET',      -- Actifs bancaires protégés
  'CUSTOMER_LIABILITY',        -- Dettes envers particuliers
  'BUSINESS_LIABILITY',        -- Dettes envers professionnels
  'AGENT_LIABILITY',           -- Dettes envers agents
  'GROUP_FUNDS',               -- Fonds collectifs autorisés
  'SETTLEMENT_IN_PROGRESS',    -- Règlements en cours
  'TAX_PAYABLE',               -- Taxes à reverser
  'FEE_REVENUE',               -- Revenus de commissions
  'AGENT_COMMISSION_EXPENSE',  -- Charges et commissions agents
  'SUSPENSE',                  -- Suspens et écarts
  'LOSSES_AND_RETURNS'         -- Comptes de pertes et retours
);

CREATE TYPE ledger.side AS ENUM ('DEBIT', 'CREDIT');

-- Assets and expenses grow with debits; liabilities and revenue grow with credits.
CREATE FUNCTION ledger.normal_side_for(f ledger.account_family) RETURNS ledger.side
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE f
    WHEN 'PROTECTED_BANK_ASSET'     THEN 'DEBIT'
    WHEN 'SETTLEMENT_IN_PROGRESS'   THEN 'DEBIT'
    WHEN 'AGENT_COMMISSION_EXPENSE' THEN 'DEBIT'
    WHEN 'LOSSES_AND_RETURNS'       THEN 'DEBIT'
    WHEN 'SUSPENSE'                 THEN 'DEBIT'
    ELSE 'CREDIT'
  END::ledger.side
$$;

-- Families that represent money owed to a holder: never negative (no credit product in v1).
CREATE FUNCTION ledger.is_holder_family(f ledger.account_family) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT f IN ('CUSTOMER_LIABILITY', 'BUSINESS_LIABILITY', 'AGENT_LIABILITY', 'GROUP_FUNDS')
$$;

CREATE TABLE ledger.ledger_accounts (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity    text        NOT NULL CHECK (legal_entity ~ '^[A-Z0-9_]{2,32}$'),
  currency        char(3)     NOT NULL REFERENCES ledger.currencies (code),
  family          ledger.account_family NOT NULL,
  normal_side     ledger.side NOT NULL,
  code            text        NOT NULL CHECK (length(code) BETWEEN 1 AND 128),
  owner_ref       text        CHECK (owner_ref IS NULL OR length(owner_ref) BETWEEN 1 AND 128),
  allow_negative  boolean     NOT NULL DEFAULT false,
  status          text        NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'FROZEN', 'CLOSED')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (legal_entity, currency, code),
  UNIQUE (id, currency, legal_entity),
  CHECK (normal_side = ledger.normal_side_for(family)),
  CHECK (NOT (allow_negative AND ledger.is_holder_family(family)))
);

-- Balance projection (spec "Wallet"): fast reads, updated atomically with entries, rebuildable.
-- posted_minor is signed in the account's normal side: credits - debits for a liability.
CREATE TABLE ledger.account_balances (
  account_id      uuid        PRIMARY KEY REFERENCES ledger.ledger_accounts (id),
  posted_minor    bigint      NOT NULL DEFAULT 0,
  held_minor      bigint      NOT NULL DEFAULT 0 CHECK (held_minor >= 0),
  allow_negative  boolean     NOT NULL,
  version         bigint      NOT NULL DEFAULT 0,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT balance_not_negative CHECK (allow_negative OR posted_minor >= 0),
  CONSTRAINT holds_within_balance CHECK (allow_negative OR held_minor <= posted_minor)
);

-- ---------------------------------------------------------------------------------------------
-- Journal.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE ledger.journal_transactions (
  id                       uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  reference                text        NOT NULL UNIQUE CHECK (length(reference) BETWEEN 1 AND 128),
  legal_entity             text        NOT NULL,
  currency                 char(3)     NOT NULL REFERENCES ledger.currencies (code),
  business_date            date        NOT NULL,
  origin_order_ref         text        CHECK (origin_order_ref IS NULL OR length(origin_order_ref) <= 128),
  corrects_transaction_id  uuid        REFERENCES ledger.journal_transactions (id),
  correction_reason        text        CHECK (correction_reason IS NULL OR length(correction_reason) BETWEEN 1 AND 500),
  content_hash             text        NOT NULL,
  posted_at                timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, currency, legal_entity),
  CHECK ((corrects_transaction_id IS NULL) = (correction_reason IS NULL))
);

CREATE TABLE ledger.journal_entries (
  id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transaction_id  uuid        NOT NULL,
  line_no         smallint    NOT NULL CHECK (line_no >= 1),
  account_id      uuid        NOT NULL,
  currency        char(3)     NOT NULL,
  legal_entity    text        NOT NULL,
  side            ledger.side NOT NULL,
  amount_minor    bigint      NOT NULL CHECK (amount_minor > 0),
  business_ref    text        CHECK (business_ref IS NULL OR length(business_ref) <= 128),
  UNIQUE (transaction_id, line_no),
  FOREIGN KEY (transaction_id, currency, legal_entity)
    REFERENCES ledger.journal_transactions (id, currency, legal_entity),
  FOREIGN KEY (account_id, currency, legal_entity)
    REFERENCES ledger.ledger_accounts (id, currency, legal_entity)
);
CREATE INDEX journal_entries_account_idx ON ledger.journal_entries (account_id);

-- Reservations (spec "FundsHold").
CREATE TABLE ledger.funds_holds (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  reference       text        NOT NULL UNIQUE CHECK (length(reference) BETWEEN 1 AND 128),
  account_id      uuid        NOT NULL REFERENCES ledger.ledger_accounts (id),
  amount_minor    bigint      NOT NULL CHECK (amount_minor > 0),
  order_ref       text        NOT NULL CHECK (length(order_ref) BETWEEN 1 AND 128),
  reason          text        NOT NULL CHECK (length(reason) BETWEEN 1 AND 200),
  expires_at      timestamptz,
  status          text        NOT NULL DEFAULT 'ACTIVE'
                              CHECK (status IN ('ACTIVE', 'RELEASED', 'CAPTURED', 'EXPIRED')),
  content_hash    text        NOT NULL,
  capture_transaction_id uuid REFERENCES ledger.journal_transactions (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  closed_at       timestamptz,
  CHECK ((status = 'ACTIVE') = (closed_at IS NULL)),
  CHECK ((status = 'CAPTURED') = (capture_transaction_id IS NOT NULL))
);
CREATE INDEX funds_holds_active_idx ON ledger.funds_holds (account_id) WHERE status = 'ACTIVE';

-- ---------------------------------------------------------------------------------------------
-- Integrity triggers.
-- ---------------------------------------------------------------------------------------------

-- Balanced and >= 2 lines, checked at COMMIT so multi-line inserts can complete first.
CREATE FUNCTION ledger.trg_check_transaction_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  -- TG_ARGV[0] names the column holding the transaction id in the triggering table.
  v_tx uuid := (to_jsonb(NEW) ->> TG_ARGV[0])::uuid;
  v_lines int;
  v_debits numeric;
  v_credits numeric;
BEGIN
  SELECT count(*),
         coalesce(sum(amount_minor) FILTER (WHERE side = 'DEBIT'), 0),
         coalesce(sum(amount_minor) FILTER (WHERE side = 'CREDIT'), 0)
    INTO v_lines, v_debits, v_credits
    FROM ledger.journal_entries WHERE transaction_id = v_tx;
  IF v_lines < 2 THEN
    RAISE EXCEPTION 'LEDGER_INVALID_POSTING: transaction % has % line(s), at least 2 required', v_tx, v_lines
      USING ERRCODE = 'AP003';
  END IF;
  IF v_debits <> v_credits THEN
    RAISE EXCEPTION 'LEDGER_INVALID_POSTING: transaction % is unbalanced (debits %, credits %)', v_tx, v_debits, v_credits
      USING ERRCODE = 'AP003';
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER journal_transaction_balanced
  AFTER INSERT ON ledger.journal_transactions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION ledger.trg_check_transaction_balanced('id');

CREATE CONSTRAINT TRIGGER journal_entry_balanced
  AFTER INSERT ON ledger.journal_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION ledger.trg_check_transaction_balanced('transaction_id');

-- Journal is append-only, for every role including the owner.
CREATE FUNCTION ledger.trg_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'LEDGER_IMMUTABLE: % on %.% is forbidden; post a linked correction instead',
    TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME USING ERRCODE = 'AP006';
END
$$;

CREATE TRIGGER journal_transactions_append_only
  BEFORE UPDATE OR DELETE ON ledger.journal_transactions
  FOR EACH ROW EXECUTE FUNCTION ledger.trg_append_only();
CREATE TRIGGER journal_transactions_no_truncate
  BEFORE TRUNCATE ON ledger.journal_transactions
  FOR EACH STATEMENT EXECUTE FUNCTION ledger.trg_append_only();
CREATE TRIGGER journal_entries_append_only
  BEFORE UPDATE OR DELETE ON ledger.journal_entries
  FOR EACH ROW EXECUTE FUNCTION ledger.trg_append_only();
CREATE TRIGGER journal_entries_no_truncate
  BEFORE TRUNCATE ON ledger.journal_entries
  FOR EACH STATEMENT EXECUTE FUNCTION ledger.trg_append_only();

-- Projection follows every entry in the same transaction, whoever inserts it.
CREATE FUNCTION ledger.trg_apply_entry_to_balance() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE ledger.account_balances b
     SET posted_minor = b.posted_minor
           + CASE WHEN NEW.side = a.normal_side THEN NEW.amount_minor ELSE -NEW.amount_minor END,
         version = b.version + 1,
         updated_at = now()
    FROM ledger.ledger_accounts a
   WHERE a.id = NEW.account_id AND b.account_id = a.id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'LEDGER_INVALID_POSTING: no balance row for account %', NEW.account_id
      USING ERRCODE = 'AP003';
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER journal_entries_apply_balance
  AFTER INSERT ON ledger.journal_entries
  FOR EACH ROW EXECUTE FUNCTION ledger.trg_apply_entry_to_balance();

-- ---------------------------------------------------------------------------------------------
-- Controlled API (SECURITY DEFINER). Error codes:
--   AP001 INSUFFICIENT_FUNDS, AP002 IDEMPOTENCY_CONFLICT, AP003 LEDGER_INVALID_POSTING,
--   AP004 ACCOUNT_RESTRICTED, AP005 HOLD_NOT_ACTIVE, AP006 LEDGER_IMMUTABLE.
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION ledger.open_account(
  p_legal_entity text, p_currency char(3), p_family ledger.account_family,
  p_code text, p_owner_ref text DEFAULT NULL, p_allow_negative boolean DEFAULT false
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ledger, pg_temp AS $$
DECLARE
  v_id uuid;
BEGIN
  INSERT INTO ledger_accounts (legal_entity, currency, family, normal_side, code, owner_ref, allow_negative)
  VALUES (p_legal_entity, p_currency, p_family, normal_side_for(p_family), p_code, p_owner_ref, p_allow_negative)
  RETURNING id INTO v_id;
  INSERT INTO account_balances (account_id, allow_negative) VALUES (v_id, p_allow_negative);
  RETURN v_id;
END
$$;

-- Internal posting routine. Caller must already hold the balance-row locks (see post_transaction).
CREATE FUNCTION ledger._post_locked(
  p_reference text, p_legal_entity text, p_currency char(3), p_business_date date,
  p_origin_order_ref text, p_lines jsonb, p_corrects uuid, p_reason text, p_hash text
) RETURNS uuid
LANGUAGE plpgsql SET search_path = ledger, pg_temp AS $$
DECLARE
  v_tx uuid;
  r record;
BEGIN
  -- Validate accounts and compute per-account effect.
  FOR r IN
    SELECT l.account_id, a.legal_entity, a.currency, a.status, a.allow_negative,
           b.posted_minor, b.held_minor,
           sum(CASE WHEN l.side = a.normal_side THEN l.amount ELSE -l.amount END) AS delta
      FROM (SELECT (e->>'account_id')::uuid AS account_id,
                   (e->>'side')::side AS side,
                   (e->>'amount_minor')::numeric AS amount
              FROM jsonb_array_elements(p_lines) e) l
      LEFT JOIN ledger_accounts a ON a.id = l.account_id
      LEFT JOIN account_balances b ON b.account_id = l.account_id
     GROUP BY l.account_id, a.legal_entity, a.currency, a.status, a.allow_negative, b.posted_minor, b.held_minor
     ORDER BY l.account_id
  LOOP
    IF r.legal_entity IS NULL THEN
      RAISE EXCEPTION 'LEDGER_INVALID_POSTING: unknown account %', r.account_id USING ERRCODE = 'AP003';
    END IF;
    IF r.legal_entity <> p_legal_entity OR r.currency <> p_currency THEN
      RAISE EXCEPTION 'LEDGER_INVALID_POSTING: account % is not in %/%', r.account_id, p_legal_entity, p_currency
        USING ERRCODE = 'AP003';
    END IF;
    IF r.status <> 'ACTIVE' THEN
      RAISE EXCEPTION 'ACCOUNT_RESTRICTED: account % is %', r.account_id, r.status USING ERRCODE = 'AP004';
    END IF;
    IF NOT r.allow_negative AND r.posted_minor + r.delta < r.held_minor THEN
      RAISE EXCEPTION 'INSUFFICIENT_FUNDS: account %', r.account_id USING ERRCODE = 'AP001';
    END IF;
  END LOOP;

  INSERT INTO journal_transactions (reference, legal_entity, currency, business_date, origin_order_ref,
                                    corrects_transaction_id, correction_reason, content_hash)
  VALUES (p_reference, p_legal_entity, p_currency, p_business_date, p_origin_order_ref,
          p_corrects, p_reason, p_hash)
  RETURNING id INTO v_tx;

  INSERT INTO journal_entries (transaction_id, line_no, account_id, currency, legal_entity, side, amount_minor, business_ref)
  SELECT v_tx, e.ord::smallint, (e.val->>'account_id')::uuid, p_currency, p_legal_entity,
         (e.val->>'side')::side, (e.val->>'amount_minor')::bigint, e.val->>'business_ref'
    FROM jsonb_array_elements(p_lines) WITH ORDINALITY AS e(val, ord);

  RETURN v_tx;
END
$$;

-- Validates the shape of the lines; returns the canonical content hash used for idempotency.
CREATE FUNCTION ledger._validate_lines(
  p_reference text, p_legal_entity text, p_currency char(3), p_business_date date,
  p_origin_order_ref text, p_lines jsonb, p_corrects uuid, p_reason text
) RETURNS text
LANGUAGE plpgsql SET search_path = ledger, pg_temp AS $$
DECLARE
  e jsonb;
  v_debits numeric := 0;
  v_credits numeric := 0;
BEGIN
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) < 2 THEN
    RAISE EXCEPTION 'LEDGER_INVALID_POSTING: at least 2 lines required' USING ERRCODE = 'AP003';
  END IF;
  IF jsonb_array_length(p_lines) > 100 THEN
    RAISE EXCEPTION 'LEDGER_INVALID_POSTING: at most 100 lines' USING ERRCODE = 'AP003';
  END IF;
  FOR e IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    IF jsonb_typeof(e->'amount_minor') <> 'string'
       OR (e->>'amount_minor') !~ '^[1-9][0-9]{0,18}$'
       OR (e->>'amount_minor')::numeric > 9223372036854775807 THEN
      RAISE EXCEPTION 'LEDGER_INVALID_POSTING: amount_minor must be a positive integer string' USING ERRCODE = 'AP003';
    END IF;
    IF coalesce(e->>'side', '') NOT IN ('DEBIT', 'CREDIT') THEN
      RAISE EXCEPTION 'LEDGER_INVALID_POSTING: side must be DEBIT or CREDIT' USING ERRCODE = 'AP003';
    END IF;
    IF coalesce(e->>'account_id', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'LEDGER_INVALID_POSTING: account_id must be a uuid' USING ERRCODE = 'AP003';
    END IF;
    IF e->>'side' = 'DEBIT' THEN
      v_debits := v_debits + (e->>'amount_minor')::numeric;
    ELSE
      v_credits := v_credits + (e->>'amount_minor')::numeric;
    END IF;
  END LOOP;
  IF v_debits <> v_credits THEN
    RAISE EXCEPTION 'LEDGER_INVALID_POSTING: debits % <> credits %', v_debits, v_credits USING ERRCODE = 'AP003';
  END IF;
  IF (p_corrects IS NULL) <> (p_reason IS NULL) THEN
    RAISE EXCEPTION 'LEDGER_INVALID_POSTING: a correction needs both the corrected transaction and a reason'
      USING ERRCODE = 'AP003';
  END IF;

  RETURN encode(sha256(convert_to(jsonb_build_object(
    'legal_entity', p_legal_entity, 'currency', p_currency, 'business_date', p_business_date,
    'origin_order_ref', p_origin_order_ref, 'corrects', p_corrects, 'reason', p_reason,
    'lines', (SELECT jsonb_agg(jsonb_build_object(
                'account_id', lower(x->>'account_id'), 'side', x->>'side',
                'amount_minor', x->>'amount_minor', 'business_ref', x->>'business_ref') ORDER BY o)
                FROM jsonb_array_elements(p_lines) WITH ORDINALITY AS t(x, o))
  )::text, 'UTF8')), 'hex');
END
$$;

-- Returns the existing transaction for a replayed reference, or raises IDEMPOTENCY_CONFLICT.
CREATE FUNCTION ledger._replay(p_reference text, p_hash text) RETURNS uuid
LANGUAGE plpgsql SET search_path = ledger, pg_temp AS $$
DECLARE
  v_id uuid;
  v_hash text;
BEGIN
  SELECT id, content_hash INTO v_id, v_hash FROM journal_transactions WHERE reference = p_reference;
  IF v_id IS NOT NULL AND v_hash <> p_hash THEN
    RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: reference % already used with different content', p_reference
      USING ERRCODE = 'AP002';
  END IF;
  RETURN v_id;
END
$$;

CREATE FUNCTION ledger.post_transaction(
  p_reference text, p_legal_entity text, p_currency char(3), p_business_date date,
  p_origin_order_ref text, p_lines jsonb,
  p_corrects_transaction_id uuid DEFAULT NULL, p_correction_reason text DEFAULT NULL
) RETURNS TABLE (transaction_id uuid, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ledger, pg_temp AS $$
DECLARE
  v_hash text;
  v_id uuid;
BEGIN
  v_hash := _validate_lines(p_reference, p_legal_entity, p_currency, p_business_date,
                            p_origin_order_ref, p_lines, p_corrects_transaction_id, p_correction_reason);

  -- Deterministic lock order (ascending account id) prevents deadlocks; the availability check
  -- below runs on locked rows, so there is no check-then-debit race.
  PERFORM 1 FROM account_balances
   WHERE account_id IN (SELECT DISTINCT (e->>'account_id')::uuid FROM jsonb_array_elements(p_lines) e)
   ORDER BY account_id FOR UPDATE;

  -- Serialize concurrent posts with the same reference.
  PERFORM pg_advisory_xact_lock(hashtextextended('ledger.tx:' || p_reference, 0));
  v_id := _replay(p_reference, v_hash);
  IF v_id IS NOT NULL THEN
    RETURN QUERY SELECT v_id, true;
    RETURN;
  END IF;

  IF p_corrects_transaction_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM journal_transactions WHERE id = p_corrects_transaction_id) THEN
    RAISE EXCEPTION 'LEDGER_INVALID_POSTING: corrected transaction % not found', p_corrects_transaction_id
      USING ERRCODE = 'AP003';
  END IF;

  v_id := _post_locked(p_reference, p_legal_entity, p_currency, p_business_date, p_origin_order_ref,
                       p_lines, p_corrects_transaction_id, p_correction_reason, v_hash);
  RETURN QUERY SELECT v_id, false;
END
$$;

CREATE FUNCTION ledger.create_hold(
  p_reference text, p_account_id uuid, p_amount_minor bigint, p_order_ref text,
  p_reason text, p_expires_at timestamptz DEFAULT NULL
) RETURNS TABLE (hold_id uuid, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ledger, pg_temp AS $$
DECLARE
  v_hash text := encode(sha256(convert_to(jsonb_build_object(
    'account_id', p_account_id, 'amount_minor', p_amount_minor::text, 'order_ref', p_order_ref,
    'reason', p_reason, 'expires_at', p_expires_at)::text, 'UTF8')), 'hex');
  v_bal account_balances%ROWTYPE;
  v_status text;
  v_existing funds_holds%ROWTYPE;
  v_id uuid;
BEGIN
  IF p_amount_minor IS NULL OR p_amount_minor <= 0 THEN
    RAISE EXCEPTION 'LEDGER_INVALID_POSTING: hold amount must be positive' USING ERRCODE = 'AP003';
  END IF;

  SELECT * INTO v_bal FROM account_balances WHERE account_id = p_account_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'LEDGER_INVALID_POSTING: unknown account %', p_account_id USING ERRCODE = 'AP003';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('ledger.hold:' || p_reference, 0));
  SELECT * INTO v_existing FROM funds_holds WHERE reference = p_reference;
  IF FOUND THEN
    IF v_existing.content_hash <> v_hash THEN
      RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: hold reference % already used with different content', p_reference
        USING ERRCODE = 'AP002';
    END IF;
    RETURN QUERY SELECT v_existing.id, true;
    RETURN;
  END IF;

  SELECT status INTO v_status FROM ledger_accounts WHERE id = p_account_id;
  IF v_status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'ACCOUNT_RESTRICTED: account % is %', p_account_id, v_status USING ERRCODE = 'AP004';
  END IF;
  IF v_bal.posted_minor - v_bal.held_minor < p_amount_minor THEN
    RAISE EXCEPTION 'INSUFFICIENT_FUNDS: account %', p_account_id USING ERRCODE = 'AP001';
  END IF;

  INSERT INTO funds_holds (reference, account_id, amount_minor, order_ref, reason, expires_at, content_hash)
  VALUES (p_reference, p_account_id, p_amount_minor, p_order_ref, p_reason, p_expires_at, v_hash)
  RETURNING id INTO v_id;

  UPDATE account_balances
     SET held_minor = held_minor + p_amount_minor, version = version + 1, updated_at = now()
   WHERE account_id = p_account_id;

  RETURN QUERY SELECT v_id, false;
END
$$;

-- Release and capture are mutually exclusive: both only act on a hold that is still ACTIVE,
-- and both lock the hold row first, then balance rows in ascending account order.
CREATE FUNCTION ledger.release_hold(p_hold_id uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ledger, pg_temp AS $$
DECLARE
  v_hold funds_holds%ROWTYPE;
BEGIN
  SELECT * INTO v_hold FROM funds_holds WHERE id = p_hold_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'HOLD_NOT_ACTIVE: hold % not found', p_hold_id USING ERRCODE = 'AP005';
  END IF;
  IF v_hold.status = 'RELEASED' THEN
    RETURN 'RELEASED';  -- idempotent replay
  END IF;
  IF v_hold.status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'HOLD_NOT_ACTIVE: hold % is %', p_hold_id, v_hold.status USING ERRCODE = 'AP005';
  END IF;

  UPDATE account_balances
     SET held_minor = held_minor - v_hold.amount_minor, version = version + 1, updated_at = now()
   WHERE account_id = v_hold.account_id;
  UPDATE funds_holds SET status = 'RELEASED', closed_at = now() WHERE id = p_hold_id;
  RETURN 'RELEASED';
END
$$;

-- Converts an active hold into a posted transaction. The lines must debit the held account by
-- exactly the held amount; the hold is consumed and the debit posted in the same transaction, so
-- the same money is never removed from "available" twice.
CREATE FUNCTION ledger.capture_hold(
  p_hold_id uuid, p_reference text, p_business_date date, p_lines jsonb
) RETURNS TABLE (transaction_id uuid, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ledger, pg_temp AS $$
DECLARE
  v_hold funds_holds%ROWTYPE;
  v_acct ledger_accounts%ROWTYPE;
  v_hash text;
  v_id uuid;
  v_held_debit numeric;
  v_held_credit numeric;
BEGIN
  SELECT * INTO v_hold FROM funds_holds WHERE id = p_hold_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'HOLD_NOT_ACTIVE: hold % not found', p_hold_id USING ERRCODE = 'AP005';
  END IF;
  SELECT * INTO v_acct FROM ledger_accounts WHERE id = v_hold.account_id;

  v_hash := _validate_lines(p_reference, v_acct.legal_entity, v_acct.currency, p_business_date,
                            v_hold.order_ref, p_lines, NULL, NULL);

  PERFORM 1 FROM account_balances
   WHERE account_id IN (SELECT DISTINCT (e->>'account_id')::uuid FROM jsonb_array_elements(p_lines) e)
   ORDER BY account_id FOR UPDATE;

  PERFORM pg_advisory_xact_lock(hashtextextended('ledger.tx:' || p_reference, 0));
  v_id := _replay(p_reference, v_hash);
  IF v_id IS NOT NULL THEN
    IF v_hold.capture_transaction_id IS DISTINCT FROM v_id THEN
      RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: reference % belongs to another transaction', p_reference
        USING ERRCODE = 'AP002';
    END IF;
    RETURN QUERY SELECT v_id, true;
    RETURN;
  END IF;

  IF v_hold.status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'HOLD_NOT_ACTIVE: hold % is %', p_hold_id, v_hold.status USING ERRCODE = 'AP005';
  END IF;
  IF v_hold.expires_at IS NOT NULL AND v_hold.expires_at <= now() THEN
    RAISE EXCEPTION 'HOLD_NOT_ACTIVE: hold % has expired', p_hold_id USING ERRCODE = 'AP005';
  END IF;

  SELECT coalesce(sum((e->>'amount_minor')::numeric) FILTER (WHERE e->>'side' = 'DEBIT'), 0),
         coalesce(sum((e->>'amount_minor')::numeric) FILTER (WHERE e->>'side' = 'CREDIT'), 0)
    INTO v_held_debit, v_held_credit
    FROM jsonb_array_elements(p_lines) e
   WHERE (e->>'account_id')::uuid = v_hold.account_id;
  IF v_held_debit <> v_hold.amount_minor OR v_held_credit <> 0 THEN
    RAISE EXCEPTION 'LEDGER_INVALID_POSTING: capture must debit the held account by exactly %', v_hold.amount_minor
      USING ERRCODE = 'AP003';
  END IF;

  UPDATE account_balances
     SET held_minor = held_minor - v_hold.amount_minor, version = version + 1, updated_at = now()
   WHERE account_id = v_hold.account_id;

  v_id := _post_locked(p_reference, v_acct.legal_entity, v_acct.currency, p_business_date,
                       v_hold.order_ref, p_lines, NULL, NULL, v_hash);

  UPDATE funds_holds
     SET status = 'CAPTURED', closed_at = now(), capture_transaction_id = v_id
   WHERE id = p_hold_id;

  RETURN QUERY SELECT v_id, false;
END
$$;

-- Expires holds whose deadline has passed, returning their amount to "available".
CREATE FUNCTION ledger.expire_holds(p_now timestamptz DEFAULT now()) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ledger, pg_temp AS $$
DECLARE
  v_hold funds_holds%ROWTYPE;
  v_count integer := 0;
BEGIN
  FOR v_hold IN
    SELECT * FROM funds_holds
     WHERE status = 'ACTIVE' AND expires_at IS NOT NULL AND expires_at <= p_now
     ORDER BY id FOR UPDATE SKIP LOCKED
  LOOP
    UPDATE account_balances
       SET held_minor = held_minor - v_hold.amount_minor, version = version + 1, updated_at = now()
     WHERE account_id = v_hold.account_id;
    UPDATE funds_holds SET status = 'EXPIRED', closed_at = now() WHERE id = v_hold.id;
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END
$$;

-- Rebuild check: projection must equal the sum of entries and of active holds.
CREATE FUNCTION ledger.verify_balances()
RETURNS TABLE (account_id uuid, projected_posted bigint, computed_posted numeric,
               projected_held bigint, computed_held numeric)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ledger, pg_temp AS $$
  SELECT b.account_id, b.posted_minor, coalesce(p.total, 0), b.held_minor, coalesce(h.total, 0)
    FROM account_balances b
    JOIN ledger_accounts a ON a.id = b.account_id
    LEFT JOIN (SELECT e.account_id,
                      sum(CASE WHEN e.side = a2.normal_side THEN e.amount_minor ELSE -e.amount_minor END) AS total
                 FROM journal_entries e JOIN ledger_accounts a2 ON a2.id = e.account_id
                GROUP BY e.account_id) p ON p.account_id = b.account_id
    LEFT JOIN (SELECT fh.account_id, sum(fh.amount_minor) AS total
                 FROM funds_holds fh WHERE fh.status = 'ACTIVE'
                GROUP BY fh.account_id) h ON h.account_id = b.account_id
   WHERE b.posted_minor <> coalesce(p.total, 0) OR b.held_minor <> coalesce(h.total, 0)
$$;

-- ---------------------------------------------------------------------------------------------
-- Privileges: read-only tables, execute only the public functions.
-- ---------------------------------------------------------------------------------------------
REVOKE ALL ON ALL TABLES IN SCHEMA ledger FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ledger FROM PUBLIC;
GRANT SELECT ON ALL TABLES IN SCHEMA ledger TO aurelius_app;
GRANT EXECUTE ON FUNCTION
  ledger.open_account(text, char, ledger.account_family, text, text, boolean),
  ledger.post_transaction(text, text, char, date, text, jsonb, uuid, text),
  ledger.create_hold(text, uuid, bigint, text, text, timestamptz),
  ledger.release_hold(uuid),
  ledger.capture_hold(uuid, text, date, jsonb),
  ledger.expire_holds(timestamptz),
  ledger.verify_balances(),
  ledger.normal_side_for(ledger.account_family),
  ledger.is_holder_family(ledger.account_family)
TO aurelius_app;
