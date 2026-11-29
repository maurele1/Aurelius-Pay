-- Phase 5, part 1: businesses (spec ch. 4, 8, 17; ADR-0005).
--   1. Organizations with a SIMULATED business verification (KYB) and a business payment account.
--   2. Memberships: role per organization and, for cashiers, per location. Leaving revokes access
--      but keeps the row, so past actions stay attributable.
--   3. Merchant locations and their tills.
--   4. Sessions know their audience: the customer app or the Business portal, never both.
--   5. Device links: the customer app lets a computer create its own passkey for the portal.

-- ---------------------------------------------------------------------------------------------
-- 1. Organizations
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.organizations (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_name           text        NOT NULL CHECK (length(legal_name) BETWEEN 2 AND 120),
  trade_name           text        CHECK (trade_name IS NULL OR length(trade_name) BETWEEN 2 AND 80),
  -- Registration number at the trade register; its format is a per-country legal rule (not checked).
  registration_number  text        NOT NULL CHECK (length(registration_number) BETWEEN 3 AND 40),
  country              char(2)     NOT NULL,
  address              text        NOT NULL CHECK (length(address) BETWEEN 3 AND 200),
  status               text        NOT NULL DEFAULT 'VERIFICATION_PENDING' CHECK (status IN (
                         'VERIFICATION_PENDING', 'ACTIVE', 'REJECTED', 'SUSPENDED', 'CLOSED')),
  kyb_status           text        NOT NULL DEFAULT 'PENDING'
                                   CHECK (kyb_status IN ('PENDING', 'VERIFIED', 'REJECTED')),
  kyb_simulation       boolean     NOT NULL,
  created_by_user_id   uuid        NOT NULL REFERENCES app.users (id),
  activated_at         timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (country, registration_number),
  CHECK ((status = 'ACTIVE') = (kyb_status = 'VERIFIED' AND activated_at IS NOT NULL)
         OR status IN ('SUSPENDED', 'CLOSED'))
);

-- A payment account is held by a person (user_id) or an organization (organization_id), never both.
ALTER TABLE app.payment_accounts ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE app.payment_accounts ADD COLUMN organization_id uuid REFERENCES app.organizations (id);
ALTER TABLE app.payment_accounts
  ADD CONSTRAINT payment_accounts_one_holder CHECK (num_nonnulls(user_id, organization_id) = 1);
CREATE UNIQUE INDEX payment_accounts_org_currency_idx
  ON app.payment_accounts (organization_id, currency) WHERE organization_id IS NOT NULL;

-- ---------------------------------------------------------------------------------------------
-- 2. Memberships. Roles (spec ch. 4):
--    OWNER   — sets up the organization, its members and locations; sees the balance.
--    MANAGER — locations, tills and cashiers; sees the balance and every collection.
--    CASHIER — one location: creates payment requests and sees that location's collections only.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.organization_memberships (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id     uuid        NOT NULL REFERENCES app.organizations (id),
  user_id             uuid        NOT NULL REFERENCES app.users (id),
  role                text        NOT NULL CHECK (role IN ('OWNER', 'MANAGER', 'CASHIER')),
  location_id         uuid,
  granted_by_user_id  uuid        NOT NULL REFERENCES app.users (id),
  granted_at          timestamptz NOT NULL DEFAULT now(),
  revoked_at          timestamptz,
  revoked_by_user_id  uuid        REFERENCES app.users (id),
  revoke_reason       text        CHECK (revoke_reason IS NULL OR length(revoke_reason) BETWEEN 3 AND 200),
  CHECK ((role = 'CASHIER') = (location_id IS NOT NULL)),
  CHECK ((revoked_at IS NULL) = (revoked_by_user_id IS NULL))
);
-- One active membership per person and organization: a change of role revokes, then grants.
CREATE UNIQUE INDEX organization_memberships_active_idx
  ON app.organization_memberships (organization_id, user_id) WHERE revoked_at IS NULL;
CREATE INDEX organization_memberships_user_idx
  ON app.organization_memberships (user_id) WHERE revoked_at IS NULL;

-- Only the revocation may change on a membership, once.
CREATE FUNCTION app.trg_membership_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'MEMBERSHIP_REVOKED: a revoked membership cannot change' USING ERRCODE = 'AP010';
  END IF;
  IF (to_jsonb(NEW) - 'revoked_at' - 'revoked_by_user_id' - 'revoke_reason')
     <> (to_jsonb(OLD) - 'revoked_at' - 'revoked_by_user_id' - 'revoke_reason') THEN
    RAISE EXCEPTION 'MEMBERSHIP_IMMUTABLE: only the revocation may change' USING ERRCODE = 'AP010';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER organization_memberships_guard BEFORE UPDATE ON app.organization_memberships
  FOR EACH ROW EXECUTE FUNCTION app.trg_membership_guard();

-- An organization always keeps at least one active owner (checked at commit).
CREATE FUNCTION app.trg_keep_an_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.role = 'OWNER' AND NEW.revoked_at IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM app.organization_memberships
        WHERE organization_id = OLD.organization_id AND role = 'OWNER' AND revoked_at IS NULL) THEN
    RAISE EXCEPTION 'LAST_OWNER: an organization keeps at least one owner' USING ERRCODE = 'AP011';
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER organization_memberships_keep_owner
  AFTER UPDATE ON app.organization_memberships DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION app.trg_keep_an_owner();

-- ---------------------------------------------------------------------------------------------
-- 3. Locations and tills
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.merchant_locations (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid        NOT NULL REFERENCES app.organizations (id),
  name             text        NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  address          text        NOT NULL CHECK (length(address) BETWEEN 3 AND 200),
  city             text        NOT NULL CHECK (length(city) BETWEEN 2 AND 80),
  -- What the location offers: in-person sales, invoices (bills), or both.
  services         text[]      NOT NULL CHECK (cardinality(services) >= 1
                                 AND services <@ ARRAY['SALES', 'INVOICES']::text[]),
  status           text        NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CLOSED')),
  created_by_user_id uuid      NOT NULL REFERENCES app.users (id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  closed_at        timestamptz,
  UNIQUE (id, organization_id),
  CHECK ((status = 'CLOSED') = (closed_at IS NOT NULL))
);
CREATE INDEX merchant_locations_org_idx ON app.merchant_locations (organization_id, created_at);

ALTER TABLE app.organization_memberships
  ADD CONSTRAINT organization_memberships_location_fk FOREIGN KEY (location_id, organization_id)
  REFERENCES app.merchant_locations (id, organization_id);

CREATE TABLE app.merchant_tills (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid        NOT NULL,
  location_id      uuid        NOT NULL,
  label            text        NOT NULL CHECK (length(label) BETWEEN 1 AND 40),
  status           text        NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CLOSED')),
  created_by_user_id uuid      NOT NULL REFERENCES app.users (id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  closed_at        timestamptz,
  FOREIGN KEY (location_id, organization_id) REFERENCES app.merchant_locations (id, organization_id),
  UNIQUE (location_id, label),
  CHECK ((status = 'CLOSED') = (closed_at IS NOT NULL))
);

-- ---------------------------------------------------------------------------------------------
-- 4. Session audience, derived by the API from the verified WebAuthn origin.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.sessions ADD COLUMN audience text NOT NULL DEFAULT 'CUSTOMER'
  CHECK (audience IN ('CUSTOMER', 'BUSINESS'));

-- ---------------------------------------------------------------------------------------------
-- 5. Device links. Created from a recent customer session; the code is shown once and only its
--    hash is stored. Redeeming it gives a short token that may register one passkey, nothing else.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.device_links (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             uuid        NOT NULL REFERENCES app.users (id),
  created_by_session  uuid        NOT NULL REFERENCES app.sessions (id),
  audience            text        NOT NULL CHECK (audience IN ('BUSINESS')),
  code_hash           text        NOT NULL UNIQUE,
  expires_at          timestamptz NOT NULL,
  redeemed_at         timestamptz,
  token_hash          text        UNIQUE,
  token_expires_at    timestamptz,
  completed_at        timestamptz,
  credential_id       uuid        REFERENCES app.device_credentials (id),
  cancelled_at        timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  CHECK ((redeemed_at IS NULL) = (token_hash IS NULL) AND (redeemed_at IS NULL) = (token_expires_at IS NULL)),
  CHECK ((completed_at IS NULL) = (credential_id IS NULL))
);
CREATE INDEX device_links_user_idx ON app.device_links (user_id, created_at DESC);

ALTER TABLE app.webauthn_challenges DROP CONSTRAINT webauthn_challenges_grant_kind_check;
ALTER TABLE app.webauthn_challenges ADD CONSTRAINT webauthn_challenges_grant_kind_check
  CHECK (grant_kind IN ('REGISTRATION', 'SESSION', 'RECOVERY', 'DEVICE_LINK'));

-- ---------------------------------------------------------------------------------------------
-- Privileges (no DELETE: memberships, locations and tills are closed, never removed).
-- ---------------------------------------------------------------------------------------------
REVOKE ALL ON app.organizations, app.organization_memberships, app.merchant_locations,
  app.merchant_tills, app.device_links FROM PUBLIC;
REVOKE ALL ON FUNCTION app.trg_membership_guard(), app.trg_keep_an_owner() FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON app.organizations, app.organization_memberships,
  app.merchant_locations, app.merchant_tills, app.device_links TO aurelius_app;
