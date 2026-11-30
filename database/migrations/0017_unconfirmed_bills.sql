-- A bill paid but never confirmed by its biller (spec ch. 9 and 25, TC-D04; ADR-0017).
--   The money is settled when the order completes; the biller's confirmation is a separate state
--   (0006). When a biller stays silent past the deadline, a reconciliation item opens for FINANCE:
--   the payment is never replayed and never marked failed. One item per payment, ever: once
--   finance resolves it, the same payment does not open a second one.

ALTER TABLE app.reconciliation_items DROP CONSTRAINT reconciliation_items_kind_check;
ALTER TABLE app.reconciliation_items ADD CONSTRAINT reconciliation_items_kind_check CHECK (kind IN (
  'PROJECTION_MISMATCH', 'HOLD_MISMATCH', 'UNBALANCED_TRANSACTION', 'NEGATIVE_BALANCE',
  'TRIAL_BALANCE', 'SETTLEMENT_MISMATCH', 'BILLER_UNCONFIRMED'));

-- A new source: the biller watch, beside the daily check and finance.
ALTER TABLE app.reconciliation_items DROP CONSTRAINT reconciliation_items_source_check;
ALTER TABLE app.reconciliation_items ADD CONSTRAINT reconciliation_items_source_check
  CHECK (source IN ('DAILY_CHECK', 'FINANCE', 'BILLER_WATCH'));

-- Only the watch below opens its items: never the application role directly.
CREATE FUNCTION app.trg_reconciliation_item_biller_watch() RETURNS trigger
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
BEGIN
  IF (NEW.source = 'BILLER_WATCH') <> (NEW.kind = 'BILLER_UNCONFIRMED') THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: an unconfirmed bill comes from the biller watch only'
      USING ERRCODE = 'AP017';
  END IF;
  IF NEW.source = 'BILLER_WATCH' AND current_user = 'aurelius_app' THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: only the biller watch records unconfirmed bills'
      USING ERRCODE = 'AP017';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER reconciliation_items_biller_watch BEFORE INSERT ON app.reconciliation_items
  FOR EACH ROW EXECUTE FUNCTION app.trg_reconciliation_item_biller_watch();

CREATE INDEX invoice_payments_pending_idx ON app.invoice_payments (created_at)
  WHERE biller_status = 'PENDING';

-- Opens an item for each payment still PENDING `p_after` after it was settled, due `p_due` later.
-- Safe to call every minute: a payment that already has an item (open or resolved) is skipped.
CREATE FUNCTION app.open_unconfirmed_bill_items(p_after interval, p_due interval)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, ledger, pg_temp AS $$
DECLARE
  v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('app.open_unconfirmed_bill_items'));
  INSERT INTO app.reconciliation_items (reference, source, kind, fingerprint, currency,
                                        difference_minor, description, details, due_at)
  SELECT 'RC-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10)), 'BILLER_WATCH',
         'BILLER_UNCONFIRMED', 'biller:' || ip.id, i.currency, ip.amount_minor,
         'A bill was paid but the biller has not confirmed it',
         jsonb_build_object('invoice_payment_id', ip.id, 'order_id', ip.order_id,
                            'invoice_reference', i.reference, 'biller_code', b.code,
                            'paid_at', to_char(ip.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                            'last_checked_at', to_char(ip.biller_checked_at AT TIME ZONE 'UTC',
                                                       'YYYY-MM-DD"T"HH24:MI:SS"Z"')),
         now() + p_due
    FROM app.invoice_payments ip
    JOIN app.invoices i ON i.id = ip.invoice_id
    JOIN app.billers b ON b.id = i.biller_id
   WHERE ip.biller_status = 'PENDING' AND ip.created_at <= now() - p_after
     AND NOT EXISTS (SELECT 1 FROM app.reconciliation_items r WHERE r.fingerprint = 'biller:' || ip.id);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count > 0 THEN
    INSERT INTO app.outbox_events (topic, aggregate_type, aggregate_id, dedupe_key, payload)
    VALUES ('reconciliation.biller_unconfirmed', 'reconciliation', 'biller-unconfirmed',
            'biller-unconfirmed:' || gen_random_uuid(), jsonb_build_object('items', v_count));
  END IF;
  RETURN v_count;
END
$$;

REVOKE ALL ON FUNCTION app.open_unconfirmed_bill_items(interval, interval),
  app.trg_reconciliation_item_biller_watch() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.open_unconfirmed_bill_items(interval, interval) TO aurelius_app;
