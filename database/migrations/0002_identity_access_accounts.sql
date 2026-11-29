-- 0002_identity_access_accounts.sql — Identity, Access and Accounts (spec ch. 4, 5, 6, 17).
--
-- Secrets are never stored in clear: tokens and backup codes as SHA-256/HMAC digests, the PIN only as
-- an argon2id verifier of an HMAC with a server-side pepper. Account numbers are never recycled and
-- account status changes follow the lifecycle of spec ch. 5, enforced here.

CREATE SCHEMA app;
REVOKE ALL ON SCHEMA app FROM PUBLIC;
GRANT USAGE ON SCHEMA app TO aurelius_app;

-- Append-only helper shared by audit and history tables.
CREATE FUNCTION app.trg_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'APPEND_ONLY: % on %.% is forbidden', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = 'AP006';
END
$$;

-- ---------------------------------------------------------------------------------------------
-- Identity
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.users (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Opaque WebAuthn user handle: no personal data (spec ch. 5).
  webauthn_handle  text        NOT NULL UNIQUE,
  language         text        NOT NULL CHECK (language IN ('fr', 'en')),
  country          char(2)     NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  email            text        CHECK (email IS NULL OR length(email) <= 254),
  status           text        NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CLOSED')),
  terms_version    text        NOT NULL CHECK (length(terms_version) BETWEEN 1 AND 32),
  terms_accepted_at timestamptz NOT NULL,
  -- Set after an account recovery; the risk policy (Phase 3) can restrict large debits for a while.
  recovered_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- Minimised personal data, kept apart from payment references (spec ch. 17).
-- The identity document number is never stored in clear: only a keyed digest and its last 4 characters.
CREATE TABLE app.person_profiles (
  user_id            uuid        PRIMARY KEY REFERENCES app.users (id),
  given_name         text        NOT NULL CHECK (length(given_name) BETWEEN 1 AND 100),
  family_name        text        NOT NULL CHECK (length(family_name) BETWEEN 1 AND 100),
  birth_date         date        NOT NULL,
  document_type      text        NOT NULL CHECK (document_type IN ('NATIONAL_ID', 'PASSPORT', 'RESIDENCE_PERMIT')),
  document_digest    text        NOT NULL,
  document_last4     text        NOT NULL CHECK (length(document_last4) BETWEEN 1 AND 4),
  submitted_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.registrations (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid        NOT NULL UNIQUE REFERENCES app.users (id),
  token_hash         text        NOT NULL UNIQUE,
  token_expires_at   timestamptz NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------------------------
-- Access: passkeys, sessions, PIN, backup codes, recovery
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.webauthn_challenges (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  purpose       text        NOT NULL CHECK (purpose IN ('REGISTER', 'LOGIN')),
  user_id       uuid        REFERENCES app.users (id),
  -- How the registration was authorised: new signup, an existing session, or a recovery case.
  grant_kind    text        CHECK (grant_kind IN ('REGISTRATION', 'SESSION', 'RECOVERY')),
  grant_ref     uuid,
  challenge     text        NOT NULL UNIQUE,
  expires_at    timestamptz NOT NULL,
  consumed_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((purpose = 'REGISTER') = (user_id IS NOT NULL AND grant_kind IS NOT NULL))
);

CREATE TABLE app.device_credentials (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid        NOT NULL REFERENCES app.users (id),
  credential_id    text        NOT NULL UNIQUE,
  public_key       bytea       NOT NULL,
  sign_count       bigint      NOT NULL DEFAULT 0 CHECK (sign_count >= 0),
  transports       text[]      NOT NULL DEFAULT '{}',
  device_name      text        CHECK (device_name IS NULL OR length(device_name) <= 64),
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_used_at     timestamptz,
  revoked_at       timestamptz,
  revoke_reason    text
);
CREATE INDEX device_credentials_user_idx ON app.device_credentials (user_id);

CREATE TABLE app.sessions (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid        NOT NULL REFERENCES app.users (id),
  credential_id      uuid        NOT NULL REFERENCES app.device_credentials (id),
  family_id          uuid        NOT NULL,
  access_hash        text        NOT NULL UNIQUE,
  access_expires_at  timestamptz NOT NULL,
  refresh_hash       text        NOT NULL UNIQUE,
  refresh_expires_at timestamptz NOT NULL,
  -- Time of the passkey verification at the origin of this family (for "recent authentication").
  authenticated_at   timestamptz NOT NULL,
  via_recovery       boolean     NOT NULL DEFAULT false,
  rotated_at         timestamptz,
  revoked_at         timestamptz,
  revoke_reason      text,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_family_idx ON app.sessions (family_id);
CREATE INDEX sessions_user_idx ON app.sessions (user_id);

CREATE TABLE app.pin_verifiers (
  user_id          uuid        PRIMARY KEY REFERENCES app.users (id),
  verifier         text        NOT NULL CHECK (verifier LIKE '$argon2id$%'),
  pepper_version   smallint    NOT NULL,
  -- Bumped on every change; payment PIN proofs (Phase 3) bind to it, so a change invalidates them.
  version          integer     NOT NULL DEFAULT 1,
  failed_attempts  integer     NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  locked_until     timestamptz,
  blocked          boolean     NOT NULL DEFAULT false,
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.backup_codes (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid        NOT NULL REFERENCES app.users (id),
  batch_id    uuid        NOT NULL,
  code_hash   text        NOT NULL UNIQUE,
  used_at     timestamptz,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX backup_codes_user_idx ON app.backup_codes (user_id);

CREATE TABLE app.recovery_cases (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid        REFERENCES app.users (id),
  method            text        NOT NULL CHECK (method IN ('BACKUP_CODE', 'IDENTITY_REVIEW')),
  status            text        NOT NULL CHECK (status IN ('APPROVED', 'REVIEW_REQUIRED', 'COMPLETED', 'REJECTED')),
  token_hash        text        UNIQUE,
  token_expires_at  timestamptz,
  evidence_note     text        CHECK (evidence_note IS NULL OR length(evidence_note) <= 2000),
  created_at        timestamptz NOT NULL DEFAULT now(),
  completed_at      timestamptz
);

-- ---------------------------------------------------------------------------------------------
-- Accounts
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.payment_accounts (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid        NOT NULL REFERENCES app.users (id),
  account_number     text        UNIQUE CHECK (account_number IS NULL OR account_number ~ '^AP[A-Z]{2}[0-9]{16}$'),
  legal_entity       text        NOT NULL,
  country            char(2)     NOT NULL,
  currency           char(3)     NOT NULL REFERENCES ledger.currencies (code),
  status             text        NOT NULL DEFAULT 'DRAFT' CHECK (status IN (
                       'DRAFT', 'VERIFICATION_PENDING', 'ACTIVE', 'RESTRICTED', 'SUSPENDED',
                       'CLOSURE_REQUESTED', 'CLOSED')),
  kyc_status         text        NOT NULL DEFAULT 'NOT_SUBMITTED'
                                 CHECK (kyc_status IN ('NOT_SUBMITTED', 'PENDING', 'VERIFIED', 'REJECTED')),
  ledger_account_id  uuid        UNIQUE REFERENCES ledger.ledger_accounts (id),
  activated_at       timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (status IN ('DRAFT', 'VERIFICATION_PENDING')
         OR (account_number IS NOT NULL AND ledger_account_id IS NOT NULL AND activated_at IS NOT NULL))
);
CREATE INDEX payment_accounts_user_idx ON app.payment_accounts (user_id);

-- Every number ever assigned, so a number is never recycled even after closure.
CREATE TABLE app.account_numbers (
  account_number      text        PRIMARY KEY,
  payment_account_id  uuid        NOT NULL UNIQUE REFERENCES app.payment_accounts (id),
  assigned_at         timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER account_numbers_append_only BEFORE UPDATE OR DELETE ON app.account_numbers
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

-- Once set, an account number can never change.
CREATE FUNCTION app.trg_payment_account_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.account_number IS NOT NULL AND NEW.account_number IS DISTINCT FROM OLD.account_number THEN
    RAISE EXCEPTION 'ACCOUNT_NUMBER_IMMUTABLE' USING ERRCODE = 'AP006';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status, NEW.status) IN (
         ('DRAFT', 'VERIFICATION_PENDING'),
         ('VERIFICATION_PENDING', 'DRAFT'),
         ('VERIFICATION_PENDING', 'ACTIVE'),
         ('ACTIVE', 'RESTRICTED'), ('ACTIVE', 'SUSPENDED'), ('ACTIVE', 'CLOSURE_REQUESTED'),
         ('RESTRICTED', 'ACTIVE'), ('RESTRICTED', 'SUSPENDED'), ('RESTRICTED', 'CLOSURE_REQUESTED'),
         ('SUSPENDED', 'ACTIVE'), ('SUSPENDED', 'RESTRICTED'), ('SUSPENDED', 'CLOSURE_REQUESTED'),
         ('CLOSURE_REQUESTED', 'CLOSED'), ('CLOSURE_REQUESTED', 'ACTIVE')
       )) THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: % -> %', OLD.status, NEW.status USING ERRCODE = 'AP007';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER payment_accounts_guard BEFORE UPDATE ON app.payment_accounts
  FOR EACH ROW EXECUTE FUNCTION app.trg_payment_account_guard();

CREATE TABLE app.account_status_history (
  id                  bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payment_account_id  uuid        NOT NULL REFERENCES app.payment_accounts (id),
  from_status         text,
  to_status           text        NOT NULL,
  reason              text        NOT NULL CHECK (length(reason) BETWEEN 1 AND 200),
  actor_user_id       uuid        REFERENCES app.users (id),
  at                  timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER account_status_history_append_only BEFORE UPDATE OR DELETE ON app.account_status_history
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

-- ---------------------------------------------------------------------------------------------
-- Audit (spec ch. 17 AuditEvent). Never contains a PIN, token, code or document number.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.audit_events (
  id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at              timestamptz NOT NULL DEFAULT now(),
  actor_user_id   uuid,
  action          text        NOT NULL CHECK (action ~ '^[A-Z_]{3,64}$'),
  object_type     text        NOT NULL,
  object_id       text,
  correlation_id  text,
  details         jsonb       NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_events_actor_idx ON app.audit_events (actor_user_id, at);
CREATE TRIGGER audit_events_append_only BEFORE UPDATE OR DELETE ON app.audit_events
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

-- ---------------------------------------------------------------------------------------------
-- Privileges: least privilege per table; no DELETE anywhere.
-- ---------------------------------------------------------------------------------------------
REVOKE ALL ON ALL TABLES IN SCHEMA app FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA app FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON
  app.users, app.person_profiles, app.registrations, app.webauthn_challenges, app.device_credentials,
  app.sessions, app.pin_verifiers, app.backup_codes, app.recovery_cases, app.payment_accounts
TO aurelius_app;
GRANT SELECT, INSERT ON app.account_numbers, app.account_status_history, app.audit_events TO aurelius_app;
