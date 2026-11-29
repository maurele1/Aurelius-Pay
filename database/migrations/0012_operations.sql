-- Phase 8, part 1: the operations staff and their access (spec ch. 4, ADR-0013).
--   1. A user is a PERSON (customer, business, agent) or STAFF, never both. A STAFF user has no
--      payment account and opens OPERATIONS sessions only; a PERSON never opens one.
--   2. Staff members, their roles (spec ch. 4) and the role combinations that are refused.
--   3. Two-person requests: one staff member prepares, another approves; never the same person,
--      never the person the request is about. The effect is applied in the approval's transaction.
--   4. Device links also carry the OPERATIONS audience: a new staff member registers the portal's
--      passkey with a one-time code, created by an approved enrollment or by the bootstrap command.
--   5. Every time a staff member opens a customer's data, the access is logged with its case.

-- ---------------------------------------------------------------------------------------------
-- 1. Person or staff.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.users ADD COLUMN kind text NOT NULL DEFAULT 'PERSON'
  CHECK (kind IN ('PERSON', 'STAFF'));

CREATE FUNCTION app.trg_user_kind_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind IS DISTINCT FROM OLD.kind THEN
    RAISE EXCEPTION 'STAFF_SEPARATION: a user stays a person or a staff member' USING ERRCODE = 'AP017';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER users_kind_fixed BEFORE UPDATE OF kind ON app.users
  FOR EACH ROW EXECUTE FUNCTION app.trg_user_kind_fixed();

ALTER TABLE app.sessions DROP CONSTRAINT sessions_audience_check;
ALTER TABLE app.sessions ADD CONSTRAINT sessions_audience_check
  CHECK (audience IN ('CUSTOMER', 'BUSINESS', 'AGENT', 'OPERATIONS'));

-- A session's audience matches who the user is: the operations portal for staff only.
CREATE FUNCTION app.trg_session_audience_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_kind text;
BEGIN
  SELECT kind INTO v_kind FROM app.users WHERE id = NEW.user_id;
  IF (NEW.audience = 'OPERATIONS') <> (v_kind = 'STAFF') THEN
    RAISE EXCEPTION 'STAFF_SEPARATION: % session for a % user', NEW.audience, v_kind
      USING ERRCODE = 'AP017';
  END IF;
  IF v_kind = 'STAFF' AND NOT EXISTS (
    SELECT 1 FROM app.staff_members WHERE user_id = NEW.user_id AND status = 'ACTIVE'
  ) THEN
    RAISE EXCEPTION 'STAFF_INACTIVE: no session for an inactive staff member' USING ERRCODE = 'AP017';
  END IF;
  RETURN NEW;
END;
$$;

-- A staff member never holds money in the app.
CREATE FUNCTION app.trg_payment_account_person_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.user_id IS NOT NULL
     AND (SELECT kind FROM app.users WHERE id = NEW.user_id) = 'STAFF' THEN
    RAISE EXCEPTION 'STAFF_SEPARATION: a staff user has no payment account or organization role' USING ERRCODE = 'AP017';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER payment_accounts_person_only BEFORE INSERT OR UPDATE OF user_id ON app.payment_accounts
  FOR EACH ROW EXECUTE FUNCTION app.trg_payment_account_person_only();
-- Nor works for an organization (Business portal, agent app) with that identity.
CREATE TRIGGER organization_memberships_person_only
  BEFORE INSERT OR UPDATE OF user_id ON app.organization_memberships
  FOR EACH ROW EXECUTE FUNCTION app.trg_payment_account_person_only();

-- ---------------------------------------------------------------------------------------------
-- 2. Staff members and roles (spec ch. 4).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.staff_members (
  user_id           uuid        PRIMARY KEY REFERENCES app.users (id),
  display_name      text        NOT NULL CHECK (length(display_name) BETWEEN 2 AND 80),
  status            text        NOT NULL DEFAULT 'PENDING_PASSKEY'
                                CHECK (status IN ('PENDING_PASSKEY', 'ACTIVE', 'SUSPENDED')),
  -- The person's own customer user, when they are also a customer: they never act on it.
  customer_user_id  uuid        REFERENCES app.users (id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  activated_at      timestamptz,
  suspended_at      timestamptz,
  CHECK (customer_user_id IS DISTINCT FROM user_id),
  CHECK (status <> 'PENDING_PASSKEY' OR activated_at IS NULL),
  CHECK (status <> 'ACTIVE' OR activated_at IS NOT NULL),
  CHECK ((status = 'SUSPENDED') = (suspended_at IS NOT NULL))
);
CREATE UNIQUE INDEX staff_members_customer_idx ON app.staff_members (customer_user_id)
  WHERE customer_user_id IS NOT NULL;

CREATE TRIGGER sessions_audience_check BEFORE INSERT ON app.sessions
  FOR EACH ROW EXECUTE FUNCTION app.trg_session_audience_check();

CREATE FUNCTION app.trg_staff_member_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'STAFF_IMMUTABLE: a staff member is never deleted' USING ERRCODE = 'AP017';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF (SELECT kind FROM app.users WHERE id = NEW.user_id) <> 'STAFF' THEN
      RAISE EXCEPTION 'STAFF_SEPARATION: a staff member is a STAFF user' USING ERRCODE = 'AP017';
    END IF;
    IF NEW.customer_user_id IS NOT NULL
       AND (SELECT kind FROM app.users WHERE id = NEW.customer_user_id) <> 'PERSON' THEN
      RAISE EXCEPTION 'STAFF_SEPARATION: the linked customer is a person' USING ERRCODE = 'AP017';
    END IF;
    IF NEW.status <> 'PENDING_PASSKEY' THEN
      RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: staff members start PENDING_PASSKEY'
        USING ERRCODE = 'AP017';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.user_id <> OLD.user_id OR NEW.created_at <> OLD.created_at
     OR NEW.customer_user_id IS DISTINCT FROM OLD.customer_user_id THEN
    RAISE EXCEPTION 'STAFF_IMMUTABLE: identity and linked customer never change' USING ERRCODE = 'AP017';
  END IF;
  -- PENDING_PASSKEY -> ACTIVE (first passkey), ACTIVE -> SUSPENDED; a suspension is final.
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'PENDING_PASSKEY' AND NEW.status = 'ACTIVE')
    OR (OLD.status IN ('PENDING_PASSKEY', 'ACTIVE') AND NEW.status = 'SUSPENDED')
  ) THEN
    RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: % -> %', OLD.status, NEW.status USING ERRCODE = 'AP017';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER staff_members_guard BEFORE INSERT OR UPDATE OR DELETE ON app.staff_members
  FOR EACH ROW EXECUTE FUNCTION app.trg_staff_member_guard();

CREATE TABLE app.ops_requests (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            text        NOT NULL
                              CHECK (kind IN ('STAFF_ENROLLMENT', 'ROLE_GRANT', 'ROLE_REVOKE', 'STAFF_SUSPEND')),
  payload         jsonb       NOT NULL,
  reason          text        NOT NULL CHECK (length(reason) BETWEEN 5 AND 500),
  initiated_by    uuid        NOT NULL REFERENCES app.staff_members (user_id),
  -- The staff member the request is about, if any: they neither prepare nor approve it.
  subject_user_id uuid        REFERENCES app.staff_members (user_id),
  status          text        NOT NULL DEFAULT 'PENDING'
                              CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED')),
  decided_by      uuid        REFERENCES app.staff_members (user_id),
  decided_at      timestamptz,
  decision_note   text        CHECK (decision_note IS NULL OR length(decision_note) <= 500),
  result          jsonb,
  expires_at      timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'PENDING') = (decided_at IS NULL)),
  CHECK (status NOT IN ('APPROVED', 'REJECTED', 'CANCELLED') OR decided_by IS NOT NULL)
);
CREATE INDEX ops_requests_pending_idx ON app.ops_requests (status, created_at);

CREATE TABLE app.staff_role_grants (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_user_id       uuid        NOT NULL REFERENCES app.staff_members (user_id),
  role                text        NOT NULL CHECK (role IN (
                                    'SUPPORT', 'COMPLIANCE', 'FRAUD', 'FINANCE', 'AUDITOR', 'ACCESS_ADMIN')),
  -- NULL only for the first administrators, created by the bootstrap command (schema owner).
  granted_by_request  uuid        REFERENCES app.ops_requests (id),
  granted_at          timestamptz NOT NULL DEFAULT now(),
  revoked_at          timestamptz,
  revoked_by_request  uuid        REFERENCES app.ops_requests (id),
  CHECK ((revoked_at IS NULL) = (revoked_by_request IS NULL))
);
CREATE UNIQUE INDEX staff_role_grants_active_idx ON app.staff_role_grants (staff_user_id, role)
  WHERE revoked_at IS NULL;

/** Who prepares and who approves each kind of request. */
CREATE FUNCTION app.ops_request_role(p_kind text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_kind
    WHEN 'STAFF_ENROLLMENT' THEN 'ACCESS_ADMIN'
    WHEN 'ROLE_GRANT' THEN 'ACCESS_ADMIN'
    WHEN 'ROLE_REVOKE' THEN 'ACCESS_ADMIN'
    WHEN 'STAFF_SUSPEND' THEN 'ACCESS_ADMIN'
  END
$$;

CREATE FUNCTION app.staff_has_role(p_user uuid, p_role text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM app.staff_role_grants g JOIN app.staff_members m ON m.user_id = g.staff_user_id
     WHERE g.staff_user_id = p_user AND g.role = p_role AND g.revoked_at IS NULL
       AND m.status = 'ACTIVE'
  )
$$;

CREATE FUNCTION app.trg_ops_request_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'REQUEST_IMMUTABLE: a request is never deleted' USING ERRCODE = 'AP017';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING' THEN
      RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: requests start PENDING' USING ERRCODE = 'AP017';
    END IF;
    IF NOT app.staff_has_role(NEW.initiated_by, app.ops_request_role(NEW.kind)) THEN
      RAISE EXCEPTION 'ROLE_REQUIRED: % prepares this request', app.ops_request_role(NEW.kind)
        USING ERRCODE = 'AP017';
    END IF;
    IF NEW.subject_user_id = NEW.initiated_by THEN
      RAISE EXCEPTION 'SELF_REQUEST: nobody prepares a request about themselves' USING ERRCODE = 'AP017';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind <> OLD.kind OR NEW.payload <> OLD.payload OR NEW.reason <> OLD.reason
     OR NEW.initiated_by <> OLD.initiated_by OR NEW.created_at <> OLD.created_at
     OR NEW.expires_at <> OLD.expires_at
     OR NEW.subject_user_id IS DISTINCT FROM OLD.subject_user_id THEN
    RAISE EXCEPTION 'REQUEST_IMMUTABLE: what was requested never changes' USING ERRCODE = 'AP017';
  END IF;
  IF OLD.status <> 'PENDING' THEN
    -- The effect's result (never a secret) is recorded once, right after the approval.
    IF NEW.status <> OLD.status OR NEW.decided_by IS DISTINCT FROM OLD.decided_by
       OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
       OR NEW.decision_note IS DISTINCT FROM OLD.decision_note
       OR (NEW.result IS DISTINCT FROM OLD.result AND (OLD.result IS NOT NULL OR OLD.status <> 'APPROVED')) THEN
      RAISE EXCEPTION 'REQUEST_IMMUTABLE: a decided request is final' USING ERRCODE = 'AP017';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status = 'APPROVED' OR NEW.status = 'REJECTED' THEN
    -- Two-person rule (spec ch. 4): never the initiator, never the subject.
    IF NEW.decided_by = NEW.initiated_by OR NEW.decided_by = NEW.subject_user_id THEN
      RAISE EXCEPTION 'SELF_APPROVAL: the initiator or the subject cannot decide' USING ERRCODE = 'AP017';
    END IF;
    IF NOT app.staff_has_role(NEW.decided_by, app.ops_request_role(NEW.kind)) THEN
      RAISE EXCEPTION 'ROLE_REQUIRED: % approves this request', app.ops_request_role(NEW.kind)
        USING ERRCODE = 'AP017';
    END IF;
    IF NEW.status = 'APPROVED' AND OLD.expires_at <= now() THEN
      RAISE EXCEPTION 'REQUEST_EXPIRED: an expired request is not approved' USING ERRCODE = 'AP017';
    END IF;
  ELSIF NEW.status = 'CANCELLED' THEN
    IF NEW.decided_by <> NEW.initiated_by THEN
      RAISE EXCEPTION 'NOT_INITIATOR: only the initiator cancels' USING ERRCODE = 'AP017';
    END IF;
  ELSIF NEW.status = 'EXPIRED' THEN
    IF OLD.expires_at > now() THEN
      RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: not expired yet' USING ERRCODE = 'AP017';
    END IF;
  ELSIF NEW.status = 'PENDING' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'REQUEST_IMMUTABLE: a pending request changes only by a decision' USING ERRCODE = 'AP017';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER ops_requests_guard BEFORE INSERT OR UPDATE OR DELETE ON app.ops_requests
  FOR EACH ROW EXECUTE FUNCTION app.trg_ops_request_guard();

CREATE FUNCTION app.trg_staff_role_grant_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_roles text[];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'ROLE_IMMUTABLE: a role grant is revoked, never deleted' USING ERRCODE = 'AP017';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.staff_user_id <> OLD.staff_user_id OR NEW.role <> OLD.role
       OR NEW.granted_by_request IS DISTINCT FROM OLD.granted_by_request
       OR NEW.granted_at <> OLD.granted_at OR OLD.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'ROLE_IMMUTABLE: a grant is only revoked, once' USING ERRCODE = 'AP017';
    END IF;
    IF NEW.revoked_at IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM app.ops_requests r
       WHERE r.id = NEW.revoked_by_request AND r.status = 'APPROVED'
         AND r.kind IN ('ROLE_REVOKE', 'STAFF_SUSPEND') AND r.subject_user_id = NEW.staff_user_id
    ) THEN
      RAISE EXCEPTION 'APPROVAL_REQUIRED: a revocation needs an approved request' USING ERRCODE = 'AP017';
    END IF;
    RETURN NEW;
  END IF;
  -- A grant comes from an approved request about this person, or from the bootstrap command,
  -- which runs as the schema owner (never as the application role).
  IF NEW.granted_by_request IS NULL THEN
    IF current_user = 'aurelius_app' OR NEW.role <> 'ACCESS_ADMIN' THEN
      RAISE EXCEPTION 'APPROVAL_REQUIRED: a role needs an approved request' USING ERRCODE = 'AP017';
    END IF;
  ELSIF NOT EXISTS (
    SELECT 1 FROM app.ops_requests r
     WHERE r.id = NEW.granted_by_request AND r.status = 'APPROVED'
       AND r.kind IN ('STAFF_ENROLLMENT', 'ROLE_GRANT') AND r.subject_user_id = NEW.staff_user_id
  ) THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: a role needs an approved request' USING ERRCODE = 'AP017';
  END IF;
  -- Refused combinations (spec ch. 4): the auditor only reads; whoever manages access has no
  -- power over funds.
  SELECT array_agg(role) INTO v_roles FROM app.staff_role_grants
   WHERE staff_user_id = NEW.staff_user_id AND revoked_at IS NULL;
  v_roles := coalesce(v_roles, '{}') || NEW.role;
  IF 'AUDITOR' = ANY (v_roles) AND cardinality(v_roles) > 1 THEN
    RAISE EXCEPTION 'ROLE_CONFLICT: the auditor holds no other role' USING ERRCODE = 'AP017';
  END IF;
  IF 'ACCESS_ADMIN' = ANY (v_roles) AND ('FINANCE' = ANY (v_roles) OR 'FRAUD' = ANY (v_roles)) THEN
    RAISE EXCEPTION 'ROLE_CONFLICT: access administration excludes finance and fraud' USING ERRCODE = 'AP017';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER staff_role_grants_guard BEFORE INSERT OR UPDATE OR DELETE ON app.staff_role_grants
  FOR EACH ROW EXECUTE FUNCTION app.trg_staff_role_grant_guard();

-- ---------------------------------------------------------------------------------------------
-- 4. Device links for the operations portal.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE app.device_links DROP CONSTRAINT device_links_audience_check;
ALTER TABLE app.device_links ADD CONSTRAINT device_links_audience_check
  CHECK (audience IN ('BUSINESS', 'AGENT', 'OPERATIONS'));
ALTER TABLE app.device_links ALTER COLUMN created_by_session DROP NOT NULL;
ALTER TABLE app.device_links ADD COLUMN created_by_request uuid REFERENCES app.ops_requests (id);
-- A customer makes their own links from a session; a staff link comes from an approved
-- enrollment (or the bootstrap command: neither session nor request).
ALTER TABLE app.device_links ADD CONSTRAINT device_links_origin_check CHECK (
  CASE WHEN audience = 'OPERATIONS' THEN created_by_session IS NULL
       ELSE created_by_session IS NOT NULL AND created_by_request IS NULL END
);

CREATE FUNCTION app.trg_device_link_staff_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.audience = 'OPERATIONS') <> ((SELECT kind FROM app.users WHERE id = NEW.user_id) = 'STAFF') THEN
    RAISE EXCEPTION 'STAFF_SEPARATION: operations links are for staff only' USING ERRCODE = 'AP017';
  END IF;
  IF NEW.audience = 'OPERATIONS' AND NEW.created_by_request IS NULL AND current_user = 'aurelius_app' THEN
    RAISE EXCEPTION 'APPROVAL_REQUIRED: a staff link needs an approved enrollment' USING ERRCODE = 'AP017';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER device_links_staff_check BEFORE INSERT ON app.device_links
  FOR EACH ROW EXECUTE FUNCTION app.trg_device_link_staff_check();

-- ---------------------------------------------------------------------------------------------
-- 5. Staff access to customer data (spec ch. 21, 23): who, whose data, for which case, why.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE app.staff_access_log (
  id               bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at               timestamptz NOT NULL DEFAULT now(),
  staff_user_id    uuid        NOT NULL REFERENCES app.staff_members (user_id),
  subject_user_id  uuid        NOT NULL REFERENCES app.users (id),
  case_type        text        NOT NULL CHECK (case_type ~ '^[A-Z_]{3,40}$'),
  case_id          text        NOT NULL CHECK (length(case_id) BETWEEN 1 AND 64),
  purpose          text        NOT NULL CHECK (purpose ~ '^[A-Z_]{3,40}$')
);
CREATE INDEX staff_access_log_subject_idx ON app.staff_access_log (subject_user_id, at);
CREATE INDEX staff_access_log_staff_idx ON app.staff_access_log (staff_user_id, at);
CREATE TRIGGER staff_access_log_append_only BEFORE UPDATE OR DELETE ON app.staff_access_log
  FOR EACH ROW EXECUTE FUNCTION app.trg_append_only();

-- ---------------------------------------------------------------------------------------------
-- Privileges: no DELETE; the access log is insert-only.
-- ---------------------------------------------------------------------------------------------
REVOKE ALL ON app.staff_members, app.staff_role_grants, app.ops_requests, app.staff_access_log
  FROM PUBLIC;
REVOKE ALL ON FUNCTION app.trg_user_kind_fixed(), app.trg_session_audience_check(),
  app.trg_payment_account_person_only(), app.trg_staff_member_guard(), app.trg_ops_request_guard(),
  app.trg_staff_role_grant_guard(), app.trg_device_link_staff_check() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ops_request_role(text), app.staff_has_role(uuid, text) TO aurelius_app;
GRANT SELECT, INSERT, UPDATE ON app.staff_members, app.staff_role_grants, app.ops_requests
  TO aurelius_app;
GRANT SELECT, INSERT ON app.staff_access_log TO aurelius_app;
