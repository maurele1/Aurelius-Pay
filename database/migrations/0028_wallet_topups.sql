-- Top-up of an account by MTN MoMo or Orange Money (spec ch. 12 "Approvisionnement et
-- disponibilité", ADR-0029). Step 2 of the diaspora plan. Everything is SIMULATED (DEC-11 open).
--   * The customer asks for a top-up: the server prices it (fee and taxes from approved rules,
--     never zero by default) and returns a quote. The customer starts it; the provider asks the
--     payer to approve on their phone with the provider's own PIN.
--   * Nothing is credited when the top-up starts or when the app comes back. Only the provider's
--     signed notice of success credits the account, once: the database refuses a SUCCEEDED top-up
--     without its ledger posting, and the posting's reference is unique per top-up.
--   * The posting debits the provider's receivable (SETTLEMENT_IN_PROGRESS, one per method) and
--     credits the customer, the fee revenue and the taxes. The provider's later payment to the bank
--     and its reconciliation come with the real provider.
--   * A top-up starts only on an open method of the account's country, on an open circuit, and
--     every notice is kept, matched or not.

ALTER TABLE app.fee_rules DROP CONSTRAINT fee_rules_operation_type_check;
ALTER TABLE app.fee_rules ADD CONSTRAINT fee_rules_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT', 'REFUND',
                            'CASH_DEPOSIT', 'CASH_WITHDRAWAL', 'PAYROLL', 'GROUP_CONTRIBUTION',
                            'WALLET_TOPUP'));
ALTER TABLE app.tax_rules DROP CONSTRAINT tax_rules_operation_type_check;
ALTER TABLE app.tax_rules ADD CONSTRAINT tax_rules_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT', 'REFUND',
                            'CASH_DEPOSIT', 'CASH_WITHDRAWAL', 'PAYROLL', 'GROUP_CONTRIBUTION',
                            'WALLET_TOPUP'));

CREATE TABLE app.wallet_topups (
  id                       uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Our reference, quoted back by the provider in its notice.
  reference                text        NOT NULL UNIQUE CHECK (reference ~ '^TU-[0-9A-Z]{12}$'),
  user_id                  uuid        NOT NULL REFERENCES app.users (id),
  payment_account_id       uuid        NOT NULL REFERENCES app.payment_accounts (id),
  customer_ledger_account_id uuid      NOT NULL REFERENCES ledger.ledger_accounts (id),
  country                  char(2)     NOT NULL REFERENCES app.countries (code),
  method                   text        NOT NULL CHECK (method IN ('MTN_MOMO', 'ORANGE_MONEY')),
  connector                text        NOT NULL,
  currency                 char(3)     NOT NULL REFERENCES ledger.currencies (code),
  -- What reaches the account; what the payer pays on the provider's side is the total.
  principal_minor          bigint      NOT NULL CHECK (principal_minor > 0),
  fee_minor                bigint      NOT NULL CHECK (fee_minor >= 0),
  tax_total_minor          bigint      NOT NULL CHECK (tax_total_minor >= 0),
  total_minor              bigint      NOT NULL,
  fee_rule_id              uuid        NOT NULL REFERENCES app.fee_rules (id),
  taxes                    jsonb       NOT NULL,
  placeholder_pricing      boolean     NOT NULL,
  -- The payer's wallet (E.164). Personal data: masked in every view and log.
  payer_phone              text        NOT NULL CHECK (payer_phone ~ '^\+[1-9][0-9]{7,14}$'),
  status                   text        NOT NULL DEFAULT 'QUOTED'
                                       CHECK (status IN ('QUOTED', 'PENDING', 'SUCCEEDED', 'FAILED')),
  provider_reference       text        UNIQUE,
  journal_transaction_id   uuid        UNIQUE,
  simulation               boolean     NOT NULL,
  quote_expires_at         timestamptz NOT NULL,
  started_at               timestamptz,
  completed_at             timestamptz,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  CHECK (total_minor = principal_minor + fee_minor + tax_total_minor),
  CHECK ((status = 'SUCCEEDED') = (journal_transaction_id IS NOT NULL)),
  CHECK ((status IN ('QUOTED')) = (started_at IS NULL)),
  CHECK ((status IN ('SUCCEEDED', 'FAILED')) = (completed_at IS NOT NULL))
);
CREATE INDEX wallet_topups_user_idx ON app.wallet_topups (user_id, created_at DESC);
CREATE INDEX wallet_topups_account_idx ON app.wallet_topups (payment_account_id, created_at);

-- Every notice received from a provider, matched or not (spec ch. 12). Append-only.
CREATE TABLE app.funding_notices (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  notice_id           text        NOT NULL UNIQUE CHECK (length(notice_id) BETWEEN 1 AND 128),
  connector           text        NOT NULL,
  method              text        NOT NULL,
  reference           text        NOT NULL,
  provider_reference  text        NOT NULL,
  status              text        NOT NULL CHECK (status IN ('SUCCEEDED', 'FAILED')),
  currency            char(3)     NOT NULL,
  amount_minor        bigint      NOT NULL,
  simulation          boolean     NOT NULL,
  -- CREDITED: the top-up was credited; FAILED: recorded as failed; UNMATCHED: no such top-up;
  -- MISMATCH: amount, currency, method or state differ (kept for reconciliation, never credited).
  outcome             text        NOT NULL CHECK (outcome IN ('CREDITED', 'FAILED', 'UNMATCHED', 'MISMATCH')),
  wallet_topup_id     uuid        REFERENCES app.wallet_topups (id),
  received_at         timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER funding_notices_append_only BEFORE UPDATE OR DELETE ON app.funding_notices
  FOR EACH ROW EXECUTE FUNCTION ledger.trg_append_only();

-- ---------------------------------------------------------------------------------------------
-- Guards
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION app.trg_wallet_topup_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_posted bigint;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'TOPUP_IMMUTABLE: a top-up is never deleted' USING ERRCODE = 'AP022';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'QUOTED' THEN
      RAISE EXCEPTION 'TOPUP_STATE: a top-up starts as a quote' USING ERRCODE = 'AP022';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM app.payment_accounts a
                    WHERE a.id = NEW.payment_account_id AND a.user_id = NEW.user_id
                      AND a.ledger_account_id = NEW.customer_ledger_account_id
                      AND a.country = NEW.country AND a.currency = NEW.currency) THEN
      RAISE EXCEPTION 'TOPUP_MISMATCH: the account, its holder, country and currency must match'
        USING ERRCODE = 'AP022';
    END IF;
  ELSE
    IF (NEW.reference, NEW.user_id, NEW.payment_account_id, NEW.customer_ledger_account_id,
        NEW.country, NEW.method, NEW.connector, NEW.currency, NEW.principal_minor, NEW.fee_minor,
        NEW.tax_total_minor, NEW.total_minor, NEW.fee_rule_id, NEW.taxes, NEW.payer_phone,
        NEW.simulation, NEW.quote_expires_at, NEW.created_at)
       IS DISTINCT FROM
       (OLD.reference, OLD.user_id, OLD.payment_account_id, OLD.customer_ledger_account_id,
        OLD.country, OLD.method, OLD.connector, OLD.currency, OLD.principal_minor, OLD.fee_minor,
        OLD.tax_total_minor, OLD.total_minor, OLD.fee_rule_id, OLD.taxes, OLD.payer_phone,
        OLD.simulation, OLD.quote_expires_at, OLD.created_at) THEN
      RAISE EXCEPTION 'TOPUP_IMMUTABLE: a top-up keeps its quote' USING ERRCODE = 'AP022';
    END IF;
    IF OLD.status IN ('SUCCEEDED', 'FAILED') THEN
      RAISE EXCEPTION 'TOPUP_STATE: a completed top-up never changes' USING ERRCODE = 'AP022';
    END IF;
    IF NEW.status <> OLD.status AND NOT (
         (OLD.status = 'QUOTED' AND NEW.status = 'PENDING') OR
         (OLD.status = 'PENDING' AND NEW.status IN ('SUCCEEDED', 'FAILED'))) THEN
      RAISE EXCEPTION 'TOPUP_STATE: % to % is not allowed', OLD.status, NEW.status
        USING ERRCODE = 'AP022';
    END IF;
    IF OLD.provider_reference IS NOT NULL
       AND NEW.provider_reference IS DISTINCT FROM OLD.provider_reference THEN
      RAISE EXCEPTION 'TOPUP_IMMUTABLE: the provider reference never changes' USING ERRCODE = 'AP022';
    END IF;
    IF OLD.status = 'QUOTED' AND NEW.status = 'PENDING' THEN
      IF OLD.quote_expires_at <= now() THEN
        RAISE EXCEPTION 'TOPUP_EXPIRED: the quote has expired' USING ERRCODE = 'AP022';
      END IF;
      -- A top-up starts only on an open method of the account's country, on an open circuit.
      IF NOT EXISTS (SELECT 1 FROM app.funding_methods f
                      WHERE f.country = NEW.country AND f.method = NEW.method AND f.enabled
                        AND f.connector = NEW.connector) THEN
        RAISE EXCEPTION 'FUNDING_METHOD_CLOSED: % is not open in %', NEW.method, NEW.country
          USING ERRCODE = 'AP022';
      END IF;
      PERFORM app.require_circuit_open('MOBILE_MONEY_TOPUP');
    END IF;
    -- Credited only with its posting: the journal transaction of this top-up, crediting the
    -- customer's ledger account by the principal.
    IF NEW.status = 'SUCCEEDED' THEN
      SELECT sum(l.amount_minor) INTO v_posted
        FROM ledger.journal_entries l JOIN ledger.journal_transactions t ON t.id = l.transaction_id
       WHERE t.id = NEW.journal_transaction_id AND t.reference = 'wallet-topup:' || NEW.id
         AND l.account_id = NEW.customer_ledger_account_id AND l.side = 'CREDIT';
      IF v_posted IS DISTINCT FROM NEW.principal_minor THEN
        RAISE EXCEPTION 'TOPUP_UNPOSTED: a top-up succeeds only with its ledger posting'
          USING ERRCODE = 'AP022';
      END IF;
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
CREATE TRIGGER wallet_topups_guard BEFORE INSERT OR UPDATE OR DELETE ON app.wallet_topups
  FOR EACH ROW EXECUTE FUNCTION app.trg_wallet_topup_guard();

-- No new price for a stopped circuit (same rule as the other quotes, ADR-0024).
CREATE FUNCTION app.trg_wallet_topup_circuit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.require_circuit_open('MOBILE_MONEY_TOPUP');
  RETURN NEW;
END
$$;
CREATE TRIGGER wallet_topups_circuit BEFORE INSERT ON app.wallet_topups
  FOR EACH ROW EXECUTE FUNCTION app.trg_wallet_topup_circuit();

REVOKE ALL ON app.wallet_topups, app.funding_notices FROM PUBLIC;
GRANT SELECT, INSERT ON app.wallet_topups TO aurelius_app;
GRANT UPDATE (status, provider_reference, journal_transaction_id, started_at, completed_at,
              updated_at)
  ON app.wallet_topups TO aurelius_app;
GRANT SELECT, INSERT ON app.funding_notices TO aurelius_app;
REVOKE ALL ON FUNCTION app.trg_wallet_topup_guard(), app.trg_wallet_topup_circuit() FROM PUBLIC;
