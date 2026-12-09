-- Inbound transfers from the diaspora through a licensed corridor partner (spec ch. 12 "Transfert
-- international partenaire", "Change et remboursement"; ADR-0031). Step 4 of the diaspora plan.
-- Everything is SIMULATED (DEC-11: no corridor partner chosen).
--   * The partner collects from the sender abroad, in the sender's currency, and does the exchange
--     under its own licence. It asks Aurelius Pay for a quote for a verified AP account; the quote
--     keeps both currencies (source amount, partner fee, rate as declared by the partner) and the
--     XAF amounts priced by Aurelius Pay. Only XAF is booked: the source currency is recorded,
--     never added to XAF (no journal mixes currencies).
--   * The account is credited only when the partner confirms, with the reference of its proof
--     that the foreign currency was repatriated (BEAC instruction of 5 May 2026 on remittance
--     prefinancing). Each transfer is one operation file; a monthly report lists them.
--   * The partner owes the XAF total (SETTLEMENT_IN_PROGRESS, one account per connector); its
--     payment to the bank and the reconciliation come with the real partner.

ALTER TABLE app.fee_rules DROP CONSTRAINT fee_rules_operation_type_check;
ALTER TABLE app.fee_rules ADD CONSTRAINT fee_rules_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT', 'REFUND',
                            'CASH_DEPOSIT', 'CASH_WITHDRAWAL', 'PAYROLL', 'GROUP_CONTRIBUTION',
                            'WALLET_TOPUP', 'CARD_TOPUP', 'INBOUND_TRANSFER'));
ALTER TABLE app.tax_rules DROP CONSTRAINT tax_rules_operation_type_check;
ALTER TABLE app.tax_rules ADD CONSTRAINT tax_rules_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT', 'REFUND',
                            'CASH_DEPOSIT', 'CASH_WITHDRAWAL', 'PAYROLL', 'GROUP_CONTRIBUTION',
                            'WALLET_TOPUP', 'CARD_TOPUP', 'INBOUND_TRANSFER'));

CREATE TABLE app.inbound_transfers (
  id                         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  reference                  text        NOT NULL UNIQUE CHECK (reference ~ '^IN-[0-9A-Z]{12}$'),
  connector                  text        NOT NULL,
  -- The partner's own identifier: one transfer per identifier and partner.
  partner_transfer_id        text        NOT NULL CHECK (length(partner_transfer_id) BETWEEN 1 AND 64),
  user_id                    uuid        NOT NULL REFERENCES app.users (id),
  payment_account_id         uuid        NOT NULL REFERENCES app.payment_accounts (id),
  customer_ledger_account_id uuid        NOT NULL REFERENCES ledger.ledger_accounts (id),
  country                    char(2)     NOT NULL REFERENCES app.countries (code),
  -- Received side, booked: what reaches the account, Aurelius Pay's fee and taxes, and the total
  -- the partner owes.
  currency                   char(3)     NOT NULL REFERENCES ledger.currencies (code),
  principal_minor            bigint      NOT NULL CHECK (principal_minor > 0),
  fee_minor                  bigint      NOT NULL CHECK (fee_minor >= 0),
  tax_total_minor            bigint      NOT NULL CHECK (tax_total_minor >= 0),
  total_minor                bigint      NOT NULL,
  fee_rule_id                uuid        NOT NULL REFERENCES app.fee_rules (id),
  taxes                      jsonb       NOT NULL,
  placeholder_pricing        boolean     NOT NULL,
  -- Source side, as declared by the licensed partner (recorded, never booked): what the sender
  -- paid, the partner's own fee, and the rate the partner applied (units of the received currency
  -- for one unit of the source currency, as a decimal string; never used to compute a balance).
  source_currency            char(3)     NOT NULL CHECK (source_currency ~ '^[A-Z]{3}$'),
  source_amount_minor        bigint      NOT NULL CHECK (source_amount_minor > 0),
  partner_fee_minor          bigint      NOT NULL CHECK (partner_fee_minor >= 0),
  fx_rate                    text        NOT NULL CHECK (fx_rate ~ '^[0-9]{1,9}(\.[0-9]{1,9})?$'),
  -- The sender (personal data: masked in every view and log) and the purpose of the transfer.
  sender_name                text        NOT NULL CHECK (length(sender_name) BETWEEN 1 AND 140),
  sender_country             char(2)     NOT NULL CHECK (sender_country ~ '^[A-Z]{2}$'),
  purpose                    text        NOT NULL CHECK (purpose IN ('FAMILY_SUPPORT', 'EDUCATION',
                                                       'HEALTH', 'HOUSING', 'GIFT', 'OTHER')),
  status                     text        NOT NULL DEFAULT 'QUOTED' CHECK (status IN ('QUOTED', 'CREDITED')),
  -- The partner's proof that the foreign currency was repatriated (BEAC), given at confirmation.
  fx_proof_reference         text        CHECK (fx_proof_reference IS NULL
                                                OR length(fx_proof_reference) BETWEEN 1 AND 128),
  journal_transaction_id     uuid        UNIQUE,
  simulation                 boolean     NOT NULL,
  quote_expires_at           timestamptz NOT NULL,
  credited_at                timestamptz,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  UNIQUE (connector, partner_transfer_id),
  CHECK (source_currency <> currency),
  CHECK (total_minor = principal_minor + fee_minor + tax_total_minor),
  CHECK ((status = 'CREDITED') = (journal_transaction_id IS NOT NULL)),
  CHECK ((status = 'CREDITED') = (credited_at IS NOT NULL)),
  CHECK ((status = 'CREDITED') = (fx_proof_reference IS NOT NULL))
);
CREATE INDEX inbound_transfers_user_idx ON app.inbound_transfers (user_id, created_at DESC);
CREATE INDEX inbound_transfers_account_idx ON app.inbound_transfers (payment_account_id, credited_at);
CREATE INDEX inbound_transfers_month_idx ON app.inbound_transfers (credited_at) WHERE status = 'CREDITED';

CREATE FUNCTION app.trg_inbound_transfer_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_posted bigint;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'INBOUND_IMMUTABLE: an inbound transfer is never deleted' USING ERRCODE = 'AP022';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'QUOTED' THEN
      RAISE EXCEPTION 'INBOUND_STATE: an inbound transfer starts as a quote' USING ERRCODE = 'AP022';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM app.payment_accounts a
                    WHERE a.id = NEW.payment_account_id AND a.user_id = NEW.user_id
                      AND a.ledger_account_id = NEW.customer_ledger_account_id
                      AND a.country = NEW.country AND a.currency = NEW.currency) THEN
      RAISE EXCEPTION 'INBOUND_MISMATCH: the account, its holder, country and currency must match'
        USING ERRCODE = 'AP022';
    END IF;
    PERFORM app.require_circuit_open('INBOUND_TRANSFER');
  ELSE
    IF (NEW.reference, NEW.connector, NEW.partner_transfer_id, NEW.user_id,
        NEW.payment_account_id, NEW.customer_ledger_account_id, NEW.country, NEW.currency,
        NEW.principal_minor, NEW.fee_minor, NEW.tax_total_minor, NEW.total_minor, NEW.fee_rule_id,
        NEW.taxes, NEW.placeholder_pricing, NEW.source_currency, NEW.source_amount_minor,
        NEW.partner_fee_minor, NEW.fx_rate, NEW.sender_name, NEW.sender_country, NEW.purpose,
        NEW.simulation, NEW.quote_expires_at, NEW.created_at)
       IS DISTINCT FROM
       (OLD.reference, OLD.connector, OLD.partner_transfer_id, OLD.user_id,
        OLD.payment_account_id, OLD.customer_ledger_account_id, OLD.country, OLD.currency,
        OLD.principal_minor, OLD.fee_minor, OLD.tax_total_minor, OLD.total_minor, OLD.fee_rule_id,
        OLD.taxes, OLD.placeholder_pricing, OLD.source_currency, OLD.source_amount_minor,
        OLD.partner_fee_minor, OLD.fx_rate, OLD.sender_name, OLD.sender_country, OLD.purpose,
        OLD.simulation, OLD.quote_expires_at, OLD.created_at) THEN
      RAISE EXCEPTION 'INBOUND_IMMUTABLE: an inbound transfer keeps its quote' USING ERRCODE = 'AP022';
    END IF;
    IF OLD.status = 'CREDITED' THEN
      RAISE EXCEPTION 'INBOUND_STATE: a credited transfer never changes' USING ERRCODE = 'AP022';
    END IF;
    IF NEW.status = 'CREDITED' THEN
      IF OLD.quote_expires_at <= now() THEN
        RAISE EXCEPTION 'INBOUND_EXPIRED: the quote has expired' USING ERRCODE = 'AP022';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM app.funding_methods f
                      WHERE f.country = NEW.country AND f.method = 'CORRIDOR_PARTNER' AND f.enabled
                        AND f.connector = NEW.connector) THEN
        RAISE EXCEPTION 'FUNDING_METHOD_CLOSED: CORRIDOR_PARTNER is not open in %', NEW.country
          USING ERRCODE = 'AP022';
      END IF;
      PERFORM app.require_circuit_open('INBOUND_TRANSFER');
      -- Credited only with its posting, crediting the customer by the principal.
      SELECT sum(l.amount_minor) INTO v_posted
        FROM ledger.journal_entries l JOIN ledger.journal_transactions t ON t.id = l.transaction_id
       WHERE t.id = NEW.journal_transaction_id AND t.reference = 'inbound-transfer:' || NEW.id
         AND l.account_id = NEW.customer_ledger_account_id AND l.side = 'CREDIT';
      IF v_posted IS DISTINCT FROM NEW.principal_minor THEN
        RAISE EXCEPTION 'INBOUND_UNPOSTED: a transfer is credited only with its ledger posting'
          USING ERRCODE = 'AP022';
      END IF;
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
CREATE TRIGGER inbound_transfers_guard BEFORE INSERT OR UPDATE OR DELETE ON app.inbound_transfers
  FOR EACH ROW EXECUTE FUNCTION app.trg_inbound_transfer_guard();

REVOKE ALL ON app.inbound_transfers FROM PUBLIC;
GRANT SELECT, INSERT ON app.inbound_transfers TO aurelius_app;
GRANT UPDATE (status, fx_proof_reference, journal_transaction_id, credited_at, updated_at)
  ON app.inbound_transfers TO aurelius_app;
REVOKE ALL ON FUNCTION app.trg_inbound_transfer_guard() FROM PUBLIC;
