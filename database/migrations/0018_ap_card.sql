-- AP card (guide "Intégrer la carte AP" v1.1, ADR-0018). No new balance, no new public code:
--   the AP code of a person or a business is its existing account number (0002).
--   1. Server feature flags for the card's channels, read by the API, changed only by the schema
--      owner (a deployment step), never by the application role.
--   2. A business can be paid by its account number (its AP code): a new lookup source
--      MERCHANT_ACCOUNT, and a merchant payment that names neither an invoice nor a location.

-- ---------------------------------------------------------------------------------------------
-- 1. Feature flags. Turning a flag off stops new card intentions on that channel; it never
--    touches orders, receipts or balances that already exist (rollback, guide p. 24).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.feature_flags (
  key         text        PRIMARY KEY CHECK (key IN (
                'quick_pay_enabled', 'payment_requests_enabled', 'qr_receive_enabled',
                'proximity_ble_enabled', 'nfc_enabled')),
  enabled     boolean     NOT NULL,
  note        text        NOT NULL CHECK (length(note) BETWEEN 3 AND 200),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

INSERT INTO app.feature_flags (key, enabled, note) VALUES
  ('quick_pay_enabled', true, 'AP card entry, pay by AP code (PR 25)'),
  ('qr_receive_enabled', true, 'Receive QR on the AP card'),
  ('payment_requests_enabled', false, 'Not built yet (PR 26)'),
  ('proximity_ble_enabled', false, 'Closed until physical phone tests (T25-T28)'),
  ('nfc_enabled', false, 'Closed: no eligible scenario (guide p. 12)');

GRANT SELECT ON app.feature_flags TO aurelius_app;

-- ---------------------------------------------------------------------------------------------
-- 2. Paying a business by its AP code.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.beneficiary_lookups DROP CONSTRAINT beneficiary_lookups_source_check;
ALTER TABLE app.beneficiary_lookups ADD CONSTRAINT beneficiary_lookups_source_check
  CHECK (source IN ('ACCOUNT_NUMBER', 'MERCHANT_ACCOUNT', 'MERCHANT_LOCATION', 'INVOICE',
                    'GROUP_CONTRIBUTION'));

-- A merchant payment may now name only the business account; it still never names a
-- contribution, and other operations keep their targets.
ALTER TABLE app.payment_quotes DROP CONSTRAINT payment_quotes_target;
ALTER TABLE app.payment_quotes ADD CONSTRAINT payment_quotes_target CHECK (CASE operation_type
    WHEN 'BILL_PAYMENT' THEN invoice_id IS NOT NULL AND contribution_id IS NULL
    WHEN 'MERCHANT_PAYMENT' THEN contribution_id IS NULL
    WHEN 'GROUP_CONTRIBUTION' THEN contribution_id IS NOT NULL
                                   AND invoice_id IS NULL AND merchant_location_id IS NULL
    ELSE invoice_id IS NULL AND merchant_location_id IS NULL AND contribution_id IS NULL END);

-- The pricing of a payment follows its payee: a business account is only ever paid as a
-- MERCHANT_PAYMENT or BILL_PAYMENT, a person never as one. Checked when the quote is written, so
-- no code path can price a shop payment as a transfer (or the reverse).
CREATE FUNCTION app.trg_quote_payee_kind() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_business boolean;
BEGIN
  SELECT organization_id IS NOT NULL INTO v_business
    FROM app.payment_accounts WHERE id = NEW.payee_account_id;
  IF NEW.operation_type IN ('MERCHANT_PAYMENT', 'BILL_PAYMENT') AND NOT v_business THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a % pays a business account', NEW.operation_type
      USING ERRCODE = 'AP018';
  END IF;
  IF NEW.operation_type IN ('INTERNAL_TRANSFER', 'GROUP_CONTRIBUTION') AND v_business THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a % never pays a business account', NEW.operation_type
      USING ERRCODE = 'AP018';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER payment_quotes_payee_kind BEFORE INSERT ON app.payment_quotes
  FOR EACH ROW EXECUTE FUNCTION app.trg_quote_payee_kind();
