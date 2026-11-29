-- Phase 5, part 2: collecting and paying (spec ch. 7, 8, 9, 13, 17; ADR-0006).
--   1. Two new operation types, priced like transfers: MERCHANT_PAYMENT and BILL_PAYMENT.
--   2. Billers: a directory of SIMULATED billers, each backed by an organization's business account.
--   3. Invoices: one engine for billers' bills and merchants' sales (payment requests).
--   4. Invoice payments: the amount applied to an invoice, recorded with the completed order; the
--      database refuses any overpayment. Money settled and the biller's confirmation are two states.
--   5. Payment links: an opaque id signed by the API (HMAC, key outside the code), with an expiry.
--   6. Lookups, quotes and orders know the invoice or the merchant location they pay.

-- ---------------------------------------------------------------------------------------------
-- 1. Operation types
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.fee_rules DROP CONSTRAINT fee_rules_operation_type_check;
ALTER TABLE app.fee_rules ADD CONSTRAINT fee_rules_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT'));
ALTER TABLE app.tax_rules DROP CONSTRAINT tax_rules_operation_type_check;
ALTER TABLE app.tax_rules ADD CONSTRAINT tax_rules_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT'));
ALTER TABLE app.payment_quotes DROP CONSTRAINT payment_quotes_operation_type_check;
ALTER TABLE app.payment_quotes ADD CONSTRAINT payment_quotes_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT'));
ALTER TABLE app.payment_orders ADD CONSTRAINT payment_orders_operation_type_check
  CHECK (operation_type IN ('INTERNAL_TRANSFER', 'MERCHANT_PAYMENT', 'BILL_PAYMENT'));

-- ---------------------------------------------------------------------------------------------
-- 2. Billers. Registered by the schema owner (seed now, Operations portal in Phase 8), never by
--    the API. Fictional names only while every biller is SIMULATED.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.billers (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  code               text        NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9_]{3,40}$'),
  display_name       text        NOT NULL CHECK (length(display_name) BETWEEN 2 AND 80),
  category           text        NOT NULL CHECK (category IN ('ELECTRICITY', 'WATER', 'SCHOOL', 'HEALTH', 'RENT')),
  -- The organization whose business account receives the payments.
  organization_id    uuid        NOT NULL UNIQUE REFERENCES app.organizations (id),
  connector          text        NOT NULL CHECK (connector IN ('SIMULATED')),
  simulation         boolean     NOT NULL,
  -- The biller sends its own confirmation after the money is settled (spec ch. 9).
  confirms_payments  boolean     NOT NULL,
  status             text        NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (connector <> 'SIMULATED' OR simulation)
);

-- ---------------------------------------------------------------------------------------------
-- 3. Invoices (spec ch. 9 "Moteur commun", ch. 17 Invoice). A BILL comes from a biller; a SALE is
--    a payment request made at a merchant location. The reference is unique per issuer, so the
--    same rent month or the same bill is one invoice, paid at most once in full (TC-D03).
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.merchant_tills ADD CONSTRAINT merchant_tills_id_location_key UNIQUE (id, location_id);

CREATE TABLE app.invoices (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  issuer_organization_id  uuid        NOT NULL REFERENCES app.organizations (id),
  kind                    text        NOT NULL CHECK (kind IN ('BILL', 'SALE')),
  biller_id               uuid        REFERENCES app.billers (id),
  location_id             uuid,
  till_id                 uuid,
  reference               text        NOT NULL CHECK (reference ~ '^[A-Z0-9][A-Z0-9_./-]{2,63}$'),
  category                text        NOT NULL CHECK (category IN (
                            'ELECTRICITY', 'WATER', 'SCHOOL', 'HEALTH', 'RENT', 'SALE')),
  -- What any payer may see: the expense, never the private file (spec ch. 9).
  public_label            text        NOT NULL CHECK (length(public_label) BETWEEN 1 AND 120),
  -- Private details (for example a diagnosis). Never returned to a payer (TC-D02).
  private_details         jsonb       CHECK (private_details IS NULL OR jsonb_typeof(private_details) = 'object'),
  currency                char(3)     NOT NULL REFERENCES ledger.currencies (code),
  -- Total due, taxes of the issuer already included (spec ch. 9).
  amount_minor            bigint      NOT NULL CHECK (amount_minor > 0),
  paid_minor              bigint      NOT NULL DEFAULT 0,
  allow_partial           boolean     NOT NULL,
  due_date                date,
  expires_at              timestamptz,
  status                  text        NOT NULL DEFAULT 'OPEN'
                                      CHECK (status IN ('OPEN', 'PARTIALLY_PAID', 'PAID', 'CANCELLED')),
  created_by_user_id      uuid        REFERENCES app.users (id),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (issuer_organization_id, reference),
  FOREIGN KEY (location_id, issuer_organization_id)
    REFERENCES app.merchant_locations (id, organization_id),
  FOREIGN KEY (till_id, location_id) REFERENCES app.merchant_tills (id, location_id),
  -- No overpayment, ever: the payments trigger below adds to paid_minor.
  CHECK (paid_minor >= 0 AND paid_minor <= amount_minor),
  CHECK (CASE status
           WHEN 'OPEN' THEN paid_minor = 0
           WHEN 'PARTIALLY_PAID' THEN paid_minor > 0 AND paid_minor < amount_minor
           WHEN 'PAID' THEN paid_minor = amount_minor
           WHEN 'CANCELLED' THEN paid_minor = 0
         END),
  CHECK ((kind = 'BILL') = (biller_id IS NOT NULL)),
  CHECK ((kind = 'SALE') = (location_id IS NOT NULL AND category = 'SALE')),
  CHECK (till_id IS NULL OR location_id IS NOT NULL),
  CHECK (kind = 'BILL' OR created_by_user_id IS NOT NULL)
);
CREATE INDEX invoices_location_idx ON app.invoices (location_id, created_at DESC) WHERE location_id IS NOT NULL;
CREATE INDEX invoices_issuer_idx ON app.invoices (issuer_organization_id, created_at DESC);

-- Only the paid amount (through a recorded payment) and the status may change; a paid or
-- cancelled invoice is final, and only an unpaid one can be cancelled.
CREATE FUNCTION app.trg_invoice_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'paid_minor' - 'status' - 'updated_at')
     <> (to_jsonb(OLD) - 'paid_minor' - 'status' - 'updated_at') THEN
    RAISE EXCEPTION 'INVOICE_IMMUTABLE: issuer, reference and amounts never change' USING ERRCODE = 'AP012';
  END IF;
  IF NEW.paid_minor <> OLD.paid_minor AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'INVOICE_IMMUTABLE: the paid amount changes only with a recorded payment' USING ERRCODE = 'AP012';
  END IF;
  IF NEW.paid_minor < OLD.paid_minor THEN
    RAISE EXCEPTION 'INVOICE_IMMUTABLE: the paid amount never decreases' USING ERRCODE = 'AP012';
  END IF;
  IF NEW.status <> OLD.status THEN
    IF OLD.status IN ('PAID', 'CANCELLED') OR (NEW.status = 'CANCELLED' AND OLD.status <> 'OPEN') THEN
      RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: invoice % -> %', OLD.status, NEW.status USING ERRCODE = 'AP012';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER invoices_guard BEFORE UPDATE ON app.invoices
  FOR EACH ROW EXECUTE FUNCTION app.trg_invoice_guard();

-- ---------------------------------------------------------------------------------------------
-- 6 (before 4, for the foreign keys). Lookups, quotes and orders.
-- ---------------------------------------------------------------------------------------------
-- A lookup names what the payer saw: an account (by number), a merchant location (static QR) or
-- an invoice (biller reference or payment link). Only number lookups count against the
-- anti-enumeration cap of account numbers; invoice references have their own cap.
ALTER TABLE app.beneficiary_lookups
  ADD COLUMN source text NOT NULL DEFAULT 'ACCOUNT_NUMBER'
    CHECK (source IN ('ACCOUNT_NUMBER', 'MERCHANT_LOCATION', 'INVOICE')),
  ADD COLUMN merchant_location_id uuid REFERENCES app.merchant_locations (id),
  ADD COLUMN invoice_id uuid REFERENCES app.invoices (id),
  ADD CONSTRAINT beneficiary_lookups_location_source CHECK (merchant_location_id IS NULL OR source = 'MERCHANT_LOCATION'),
  ADD CONSTRAINT beneficiary_lookups_invoice_source CHECK (invoice_id IS NULL OR source = 'INVOICE'),
  ADD CONSTRAINT beneficiary_lookups_target CHECK (payee_account_id IS NULL OR CASE source
    WHEN 'MERCHANT_LOCATION' THEN merchant_location_id IS NOT NULL
    WHEN 'INVOICE' THEN invoice_id IS NOT NULL
    ELSE true END);
CREATE INDEX beneficiary_lookups_invoice_idx ON app.beneficiary_lookups (invoice_id, requester_user_id)
  WHERE invoice_id IS NOT NULL;

ALTER TABLE app.payment_quotes
  ADD COLUMN invoice_id uuid REFERENCES app.invoices (id),
  ADD COLUMN merchant_location_id uuid REFERENCES app.merchant_locations (id),
  ADD CONSTRAINT payment_quotes_target CHECK (CASE operation_type
    WHEN 'BILL_PAYMENT' THEN invoice_id IS NOT NULL
    WHEN 'MERCHANT_PAYMENT' THEN invoice_id IS NOT NULL OR merchant_location_id IS NOT NULL
    ELSE invoice_id IS NULL AND merchant_location_id IS NULL END);

-- Immutable like the other parties of an order (the order guard compares every other column).
ALTER TABLE app.payment_orders
  ADD COLUMN invoice_id uuid REFERENCES app.invoices (id),
  ADD COLUMN merchant_location_id uuid REFERENCES app.merchant_locations (id);
CREATE INDEX payment_orders_invoice_idx ON app.payment_orders (invoice_id) WHERE invoice_id IS NOT NULL;
CREATE INDEX payment_orders_location_completed_idx
  ON app.payment_orders (merchant_location_id, completed_at DESC) WHERE status = 'COMPLETED';

-- ---------------------------------------------------------------------------------------------
-- 4. Invoice payments (spec ch. 17 InvoicePayment). Written in the transaction of the ledger
--    posting, for a COMPLETED order of the same invoice and amount. Adding the payment adds to the
--    invoice's paid amount; the invoice CHECK refuses anything beyond the amount due (TC-D01).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.invoice_payments (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id         uuid        NOT NULL REFERENCES app.invoices (id),
  order_id           uuid        NOT NULL UNIQUE REFERENCES app.payment_orders (id),
  amount_minor       bigint      NOT NULL CHECK (amount_minor > 0),
  -- Settlement is final once the order is COMPLETED; the biller's confirmation is a separate,
  -- later state. A silent biller leaves PENDING, never "failed", and nothing is paid again (TC-D04).
  biller_status      text        NOT NULL CHECK (biller_status IN ('NOT_REQUIRED', 'PENDING', 'CONFIRMED')),
  biller_reference   text        CHECK (biller_reference IS NULL OR biller_reference ~ '^[A-Za-z0-9_.:-]{3,64}$'),
  biller_checked_at  timestamptz,
  confirmed_at       timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((biller_status = 'CONFIRMED') = (confirmed_at IS NOT NULL AND biller_reference IS NOT NULL))
);
CREATE INDEX invoice_payments_invoice_idx ON app.invoice_payments (invoice_id, created_at);

CREATE FUNCTION app.trg_invoice_payment_apply() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_order record;
  v_invoice record;
BEGIN
  SELECT invoice_id, principal_minor, status INTO v_order FROM app.payment_orders WHERE id = NEW.order_id;
  IF v_order.invoice_id IS DISTINCT FROM NEW.invoice_id OR v_order.principal_minor <> NEW.amount_minor
     OR v_order.status <> 'COMPLETED' THEN
    RAISE EXCEPTION 'INVOICE_PAYMENT_MISMATCH: the payment must be the completed order of this invoice'
      USING ERRCODE = 'AP012';
  END IF;
  SELECT status, expires_at INTO v_invoice FROM app.invoices WHERE id = NEW.invoice_id FOR UPDATE;
  IF v_invoice.status NOT IN ('OPEN', 'PARTIALLY_PAID') THEN
    RAISE EXCEPTION 'INVOICE_NOT_PAYABLE: invoice is %', v_invoice.status USING ERRCODE = 'AP012';
  END IF;
  IF v_invoice.expires_at IS NOT NULL AND v_invoice.expires_at <= now() THEN
    RAISE EXCEPTION 'INVOICE_NOT_PAYABLE: invoice expired' USING ERRCODE = 'AP012';
  END IF;
  UPDATE app.invoices
     SET paid_minor = paid_minor + NEW.amount_minor,
         status = CASE WHEN paid_minor + NEW.amount_minor = amount_minor THEN 'PAID' ELSE 'PARTIALLY_PAID' END,
         updated_at = now()
   WHERE id = NEW.invoice_id;
  RETURN NEW;
END
$$;
CREATE TRIGGER invoice_payments_apply AFTER INSERT ON app.invoice_payments
  FOR EACH ROW EXECUTE FUNCTION app.trg_invoice_payment_apply();

-- Only the biller's confirmation may be recorded, once.
CREATE FUNCTION app.trg_invoice_payment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'biller_status' - 'biller_reference' - 'biller_checked_at' - 'confirmed_at')
     <> (to_jsonb(OLD) - 'biller_status' - 'biller_reference' - 'biller_checked_at' - 'confirmed_at') THEN
    RAISE EXCEPTION 'INVOICE_PAYMENT_IMMUTABLE: only the biller confirmation may change' USING ERRCODE = 'AP012';
  END IF;
  IF NEW.biller_status <> OLD.biller_status AND NOT (OLD.biller_status = 'PENDING' AND NEW.biller_status = 'CONFIRMED') THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: biller % -> %', OLD.biller_status, NEW.biller_status USING ERRCODE = 'AP012';
  END IF;
  IF OLD.biller_status = 'CONFIRMED' AND (NEW.biller_reference IS DISTINCT FROM OLD.biller_reference
     OR NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at) THEN
    RAISE EXCEPTION 'INVOICE_PAYMENT_IMMUTABLE: a confirmation never changes' USING ERRCODE = 'AP012';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER invoice_payments_guard BEFORE UPDATE ON app.invoice_payments
  FOR EACH ROW EXECUTE FUNCTION app.trg_invoice_payment_guard();

-- ---------------------------------------------------------------------------------------------
-- 5. Payment links. The link carries this id and an HMAC signature, nothing personal; opening it
--    shows the request and never debits (spec ch. 8).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.payment_links (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id          uuid        NOT NULL REFERENCES app.invoices (id),
  expires_at          timestamptz NOT NULL,
  created_by_user_id  uuid        NOT NULL REFERENCES app.users (id),
  revoked_at          timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at)
);
CREATE INDEX payment_links_invoice_idx ON app.payment_links (invoice_id);

-- ---------------------------------------------------------------------------------------------
-- Privileges (no DELETE). Billers are read-only for the API.
-- ---------------------------------------------------------------------------------------------
REVOKE ALL ON app.billers, app.invoices, app.invoice_payments, app.payment_links FROM PUBLIC;
REVOKE ALL ON FUNCTION app.trg_invoice_guard(), app.trg_invoice_payment_apply(),
  app.trg_invoice_payment_guard() FROM PUBLIC;
GRANT SELECT ON app.billers TO aurelius_app;
GRANT SELECT, INSERT, UPDATE ON app.invoices, app.invoice_payments, app.payment_links TO aurelius_app;
