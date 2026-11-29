-- Phase 4 preparation: review fixes from Phase 3 and what the customer app needs (ADR-0004).
--   1. Pricing rules can no longer overlap (database exclusion constraints).
--   2. Orders held for a risk review expire with their hold, which returns the funds.
--   3. Favorites: beneficiaries a customer already paid or looked up.

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ---------------------------------------------------------------------------------------------
-- 1. No two approved rules for the same operation, period and amount band (fees), or the same
--    tax code and period (taxes). Placeholder and real rules are kept apart: production ignores
--    placeholders. Deferred, so a new version and the end date of the previous one can be written
--    in either order within one transaction.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.fee_rules ADD CONSTRAINT fee_rules_no_overlap EXCLUDE USING gist (
  operation_type WITH =, country WITH =, currency WITH =, channel WITH =, placeholder WITH =,
  int8range(min_amount_minor, max_amount_minor) WITH &&,
  tstzrange(effective_from, effective_to) WITH &&
) WHERE (approved_by IS NOT NULL) DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE app.tax_rules ADD CONSTRAINT tax_rules_no_overlap EXCLUDE USING gist (
  tax_code WITH =, jurisdiction WITH =, operation_type WITH =, currency WITH =, placeholder WITH =,
  tstzrange(effective_from, effective_to) WITH &&
) WHERE (approved_by IS NOT NULL) DEFERRABLE INITIALLY DEFERRED;

-- ---------------------------------------------------------------------------------------------
-- 2. A review that is not decided before its hold expires ends the order: the hold is released,
--    the order becomes EXPIRED (REVIEW_TIMEOUT), an event and a notification are written, all in
--    the caller's transaction. Lock order as for authorization: order row, then hold, then balance.
--    Called by the worker for everyone and by the API for one user before reading their orders.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION app.expire_review_orders(p_user_id uuid DEFAULT NULL) RETURNS integer
LANGUAGE plpgsql SET search_path = app, pg_temp AS $$
DECLARE
  v_order record;
  v_count integer := 0;
BEGIN
  FOR v_order IN
    SELECT o.id, o.user_id, o.hold_id
      FROM app.payment_orders o
      JOIN ledger.funds_holds h ON h.id = o.hold_id
     WHERE o.status = 'AWAITING_REVIEW'
       AND h.expires_at IS NOT NULL AND h.expires_at <= now()
       AND (p_user_id IS NULL OR o.user_id = p_user_id)
     ORDER BY o.id
       FOR UPDATE OF o SKIP LOCKED
  LOOP
    -- ledger.expire_holds may already have closed it; release only a hold still active.
    IF (SELECT status FROM ledger.funds_holds WHERE id = v_order.hold_id) = 'ACTIVE' THEN
      PERFORM ledger.release_hold(v_order.hold_id);
    END IF;
    UPDATE app.payment_orders
       SET status = 'EXPIRED', status_reason = 'REVIEW_TIMEOUT', updated_at = now()
     WHERE id = v_order.id;
    INSERT INTO app.payment_order_events (order_id, from_status, to_status, event)
    VALUES (v_order.id, 'AWAITING_REVIEW', 'EXPIRED', 'REVIEW_TIMEOUT');
    INSERT INTO app.outbox_events (topic, aggregate_type, aggregate_id, dedupe_key, payload)
    VALUES ('payment.review_expired', 'payment_order', v_order.id::text, v_order.id || ':review_expired',
            jsonb_build_object('order_id', v_order.id::text, 'user_id', v_order.user_id::text))
    ON CONFLICT (topic, dedupe_key) DO NOTHING;
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END
$$;

-- ---------------------------------------------------------------------------------------------
-- 3. Favorites. Only created from the customer's own completed payment or beneficiary lookup
--    (checked by the API), never from a guessed number, so they cannot be used to probe accounts.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.favorites (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid        NOT NULL REFERENCES app.users (id),
  payee_account_id uuid        NOT NULL REFERENCES app.payment_accounts (id),
  nickname         text        CHECK (nickname IS NULL OR length(nickname) BETWEEN 1 AND 40),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, payee_account_id)
);
CREATE INDEX favorites_user_idx ON app.favorites (user_id, created_at DESC);

-- Activity of an account as payee (incoming payments).
CREATE INDEX payment_orders_payee_completed_idx
  ON app.payment_orders (payee_account_id, completed_at DESC) WHERE status = 'COMPLETED';
CREATE INDEX payment_orders_payer_created_idx
  ON app.payment_orders (payer_account_id, created_at DESC);

REVOKE ALL ON app.favorites FROM PUBLIC;
REVOKE ALL ON FUNCTION app.expire_review_orders(uuid) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.favorites TO aurelius_app;
GRANT EXECUTE ON FUNCTION app.expire_review_orders(uuid) TO aurelius_app;
