-- Top-up by card (Visa, Mastercard, Apple Pay, Google Pay) through the acquirer's hosted page,
-- and card chargebacks (spec ch. 12, ADR-0030). Step 3 of the diaspora plan. SIMULATED (DEC-11).
--   * A card top-up is a wallet top-up with method CARD: no payer phone; the start returns the
--     acquirer's hosted page, where the payer enters the card (and 3-D Secure). Card data never
--     reaches the API. Only the acquirer's signed notice credits the account, as for mobile money.
--   * Its own circuit (CARD_TOPUP) and its own operation type (CARD_TOPUP) for fees and taxes.
--   * A chargeback takes back what the payer paid. The platform recovers the principal from the
--     customer's available balance, never more: a customer balance never goes negative. What is
--     not recovered stays a receivable (SETTLEMENT_IN_PROGRESS, CHARGEBACK_DUE) until it is
--     recovered or written off as a loss by an approved two-person adjustment, and the account
--     cannot top up by card again while it owes part of a chargeback. Every chargeback is kept.

ALTER TABLE app.fee_rules DROP CONSTRAINT fee_rules_operation_type_check;
ALTER TABLE app.fee_rules ADD CONSTRAINT fee_rules_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT', 'REFUND',
                            'CASH_DEPOSIT', 'CASH_WITHDRAWAL', 'PAYROLL', 'GROUP_CONTRIBUTION',
                            'WALLET_TOPUP', 'CARD_TOPUP'));
ALTER TABLE app.tax_rules DROP CONSTRAINT tax_rules_operation_type_check;
ALTER TABLE app.tax_rules ADD CONSTRAINT tax_rules_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT', 'REFUND',
                            'CASH_DEPOSIT', 'CASH_WITHDRAWAL', 'PAYROLL', 'GROUP_CONTRIBUTION',
                            'WALLET_TOPUP', 'CARD_TOPUP'));

ALTER TABLE app.wallet_topups DROP CONSTRAINT wallet_topups_method_check;
ALTER TABLE app.wallet_topups ADD CONSTRAINT wallet_topups_method_check
  CHECK (method IN ('MTN_MOMO', 'ORANGE_MONEY', 'CARD'));
ALTER TABLE app.wallet_topups ALTER COLUMN payer_phone DROP NOT NULL;
-- A wallet number for mobile money; none for a card (the card stays on the acquirer's page).
ALTER TABLE app.wallet_topups ADD CONSTRAINT wallet_topups_payer_phone_method
  CHECK ((method = 'CARD') = (payer_phone IS NULL));
-- The acquirer's hosted page for a card top-up, kept so the app can open it again.
ALTER TABLE app.wallet_topups ADD COLUMN hosted_page_url text
  CHECK (hosted_page_url IS NULL OR hosted_page_url ~ '^https://');
ALTER TABLE app.wallet_topups ADD CONSTRAINT wallet_topups_hosted_page_card
  CHECK (hosted_page_url IS NULL OR method = 'CARD');
GRANT UPDATE (hosted_page_url) ON app.wallet_topups TO aurelius_app;

-- Every chargeback received from an acquirer, applied or not. Append-only.
CREATE TABLE app.card_chargebacks (
  id                     uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  chargeback_id          text        NOT NULL UNIQUE CHECK (length(chargeback_id) BETWEEN 1 AND 128),
  connector              text        NOT NULL,
  reference              text        NOT NULL,
  provider_reference     text        NOT NULL,
  currency               char(3)     NOT NULL,
  amount_minor           bigint      NOT NULL,
  reason_code            text        NOT NULL CHECK (length(reason_code) BETWEEN 1 AND 32),
  simulation             boolean     NOT NULL,
  -- APPLIED: taken back on the ledger; UNMATCHED: no such card top-up; MISMATCH: not a credited
  -- card top-up, or amount, currency or references differ, or already charged back.
  outcome                text        NOT NULL CHECK (outcome IN ('APPLIED', 'UNMATCHED', 'MISMATCH')),
  wallet_topup_id        uuid        REFERENCES app.wallet_topups (id),
  -- Of the principal, what was taken back from the customer's available balance and what the
  -- customer still owes; outstanding is all of the amount not taken back (fee and taxes included),
  -- kept as a receivable.
  recovered_minor        bigint      CHECK (recovered_minor >= 0),
  unrecovered_minor      bigint      CHECK (unrecovered_minor >= 0),
  outstanding_minor             bigint      CHECK (outstanding_minor >= 0),
  journal_transaction_id uuid        UNIQUE,
  received_at            timestamptz NOT NULL DEFAULT now(),
  CHECK ((outcome = 'APPLIED') = (journal_transaction_id IS NOT NULL)),
  CHECK ((outcome = 'APPLIED') = (recovered_minor IS NOT NULL AND unrecovered_minor IS NOT NULL
                                  AND outstanding_minor IS NOT NULL)),
  CHECK (outcome <> 'APPLIED' OR recovered_minor + outstanding_minor = amount_minor)
);
-- One card top-up is charged back at most once.
CREATE UNIQUE INDEX card_chargebacks_one_per_topup ON app.card_chargebacks (wallet_topup_id)
  WHERE outcome = 'APPLIED';
CREATE TRIGGER card_chargebacks_append_only BEFORE UPDATE OR DELETE ON app.card_chargebacks
  FOR EACH ROW EXECUTE FUNCTION ledger.trg_append_only();

-- An applied chargeback is the exact reversal of its card top-up: the acquirer's receivable is
-- credited by the top-up's total and the customer debited by what was recovered, never more than
-- the principal, under the reference card-chargeback:{top-up}.
CREATE FUNCTION app.trg_card_chargeback_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  t app.wallet_topups%ROWTYPE;
  v_taken bigint;
BEGIN
  IF NEW.outcome <> 'APPLIED' THEN
    RETURN NEW;
  END IF;
  SELECT * INTO t FROM app.wallet_topups WHERE id = NEW.wallet_topup_id;
  IF t.id IS NULL OR t.method <> 'CARD' OR t.status <> 'SUCCEEDED'
     OR t.total_minor <> NEW.amount_minor OR t.currency <> NEW.currency
     OR t.connector <> NEW.connector THEN
    RAISE EXCEPTION 'CHARGEBACK_MISMATCH: only a credited card top-up, for its total, is charged back'
      USING ERRCODE = 'AP022';
  END IF;
  IF NEW.recovered_minor + NEW.unrecovered_minor <> t.principal_minor THEN
    RAISE EXCEPTION 'CHARGEBACK_MISMATCH: recovered and owed make the principal' USING ERRCODE = 'AP022';
  END IF;
  SELECT coalesce(sum(l.amount_minor), 0) INTO v_taken
    FROM ledger.journal_entries l JOIN ledger.journal_transactions x ON x.id = l.transaction_id
   WHERE x.id = NEW.journal_transaction_id AND x.reference = 'card-chargeback:' || t.id
     AND l.account_id = t.customer_ledger_account_id AND l.side = 'DEBIT';
  IF NOT EXISTS (SELECT 1 FROM ledger.journal_transactions x
                  WHERE x.id = NEW.journal_transaction_id
                    AND x.reference = 'card-chargeback:' || t.id)
     OR v_taken <> NEW.recovered_minor THEN
    RAISE EXCEPTION 'CHARGEBACK_UNPOSTED: a chargeback is applied only with its ledger posting'
      USING ERRCODE = 'AP022';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER card_chargebacks_guard BEFORE INSERT ON app.card_chargebacks
  FOR EACH ROW EXECUTE FUNCTION app.trg_card_chargeback_guard();

-- An account that still owes a chargeback does not top up by card again.
CREATE FUNCTION app.card_topup_blocked(p_account uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM app.card_chargebacks c JOIN app.wallet_topups t
                   ON t.id = c.wallet_topup_id
                  WHERE t.payment_account_id = p_account AND c.outcome = 'APPLIED'
                    AND c.unrecovered_minor > 0)
$$;

-- Each method stops with its own circuit (ADR-0024, ADR-0028).
CREATE FUNCTION app.topup_circuit(p_method text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE WHEN p_method = 'CARD' THEN 'CARD_TOPUP' ELSE 'MOBILE_MONEY_TOPUP' END
$$;

CREATE OR REPLACE FUNCTION app.trg_wallet_topup_circuit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.require_circuit_open(app.topup_circuit(NEW.method));
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION app.trg_wallet_topup_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
    IF NEW.method = 'CARD' AND app.card_topup_blocked(NEW.payment_account_id) THEN
      RAISE EXCEPTION 'CARD_TOPUP_BLOCKED: a chargeback on this account is not recovered'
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
    IF OLD.hosted_page_url IS NOT NULL
       AND NEW.hosted_page_url IS DISTINCT FROM OLD.hosted_page_url THEN
      RAISE EXCEPTION 'TOPUP_IMMUTABLE: the payment page never changes' USING ERRCODE = 'AP022';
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
      PERFORM app.require_circuit_open(app.topup_circuit(NEW.method));
      IF NEW.method = 'CARD' AND app.card_topup_blocked(NEW.payment_account_id) THEN
        RAISE EXCEPTION 'CARD_TOPUP_BLOCKED: a chargeback on this account is not recovered'
          USING ERRCODE = 'AP022';
      END IF;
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

REVOKE ALL ON app.card_chargebacks FROM PUBLIC;
GRANT SELECT, INSERT ON app.card_chargebacks TO aurelius_app;
REVOKE ALL ON FUNCTION app.trg_card_chargeback_guard() FROM PUBLIC;
