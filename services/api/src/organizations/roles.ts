/**
 * Business roles (spec ch. 4) and what each may do. Checked by the server on every request and
 * every object; the portal only hides what a role cannot use.
 */
export type OrgRole = 'OWNER' | 'MANAGER' | 'CASHIER';

export type OrgPermission =
  | 'org.view'
  | 'org.balance'
  | 'locations.manage'
  | 'locations.view_all'
  | 'members.view'
  | 'members.manage';

const PERMISSIONS: Record<OrgRole, readonly OrgPermission[]> = {
  OWNER: [
    'org.view',
    'org.balance',
    'locations.manage',
    'locations.view_all',
    'members.view',
    'members.manage',
  ],
  MANAGER: [
    'org.view',
    'org.balance',
    'locations.manage',
    'locations.view_all',
    'members.view',
    'members.manage',
  ],
  // A cashier sees its own location only, never the balance or the other members.
  CASHIER: ['org.view'],
};

export function can(role: OrgRole, permission: OrgPermission): boolean {
  return PERMISSIONS[role].includes(permission);
}

/** Who may grant or revoke which role: an owner any role, a manager cashiers only. */
export function canManageRole(actor: OrgRole, target: OrgRole): boolean {
  if (actor === 'OWNER') return true;
  if (actor === 'MANAGER') return target === 'CASHIER';
  return false;
}
