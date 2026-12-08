import { ACCESS_POLICY } from '../access/access.policy.js';
import { linkCodeHash, newLinkCode, normalizeLinkCode } from '../access/device-links.service.js';
import { newWebAuthnHandle } from '../access/webauthn.service.js';
import type { Queryable } from '../common/audit.service.js';

/** Staff roles (spec ch. 4). ACCESS_ADMIN manages access and nothing else. */
export const STAFF_ROLES = [
  'SUPPORT',
  'COMPLIANCE',
  'FRAUD',
  'FINANCE',
  'AUDITOR',
  'ACCESS_ADMIN',
] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

/** Internal charter version accepted by staff (they never accept the customer terms). */
export const STAFF_TERMS_VERSION = 'staff-charter-draft';

/**
 * Refused combinations, also enforced by the database (ADR-0013): the auditor only reads, and
 * whoever manages access has no power over funds.
 */
export function roleConflict(roles: readonly StaffRole[]): string | null {
  const set = new Set(roles);
  if (set.has('AUDITOR') && set.size > 1) return 'AUDITOR_EXCLUSIVE';
  if (set.has('ACCESS_ADMIN') && (set.has('FINANCE') || set.has('FRAUD'))) {
    return 'ACCESS_ADMIN_NO_FUNDS';
  }
  return null;
}

/** A new STAFF user and its staff member, PENDING_PASSKEY until the portal passkey exists. */
export async function createStaffMember(
  db: Queryable,
  input: { displayName: string; language: 'fr' | 'en'; customerUserId: string | null },
): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO app.users (webauthn_handle, language, country, terms_version, terms_accepted_at, kind)
     SELECT $1, $2, home_country, $3, now(), 'STAFF' FROM app.platform_settings RETURNING id`,
    [newWebAuthnHandle(), input.language, STAFF_TERMS_VERSION],
  );
  const userId = rows[0]!.id;
  await db.query(
    `INSERT INTO app.staff_members (user_id, display_name, customer_user_id) VALUES ($1, $2, $3)`,
    [userId, input.displayName, input.customerUserId],
  );
  return userId;
}

/**
 * The one-time code with which the new staff member registers the operations portal's passkey
 * (the device-link mechanism, audience OPERATIONS). Only its hash is stored.
 */
export async function createStaffLink(
  db: Queryable,
  userId: string,
  requestId: string | null,
): Promise<{ device_link_id: string; code: string; expires_at: string }> {
  const code = newLinkCode();
  await db.query(
    `UPDATE app.device_links SET cancelled_at = now()
      WHERE user_id = $1 AND completed_at IS NULL AND cancelled_at IS NULL`,
    [userId],
  );
  const { rows } = await db.query<{ id: string; expires_at: Date }>(
    `INSERT INTO app.device_links (user_id, created_by_request, audience, code_hash, expires_at)
     VALUES ($1, $2, 'OPERATIONS', $3, now() + make_interval(secs => $4))
     RETURNING id, expires_at`,
    [
      userId,
      requestId,
      linkCodeHash(normalizeLinkCode(code)!),
      ACCESS_POLICY.operationsEnrollmentCodeTtlSeconds,
    ],
  );
  return { device_link_id: rows[0]!.id, code, expires_at: rows[0]!.expires_at.toISOString() };
}
