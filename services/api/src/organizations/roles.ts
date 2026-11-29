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
  | 'members.manage'
  | 'sales.create';

const PERMISSIONS: Record<OrgRole, readonly OrgPermission[]> = {
  OWNER: [
    'org.view',
    'org.balance',
    'locations.manage',
    'locations.view_all',
    'members.view',
    'members.manage',
    'sales.create',
  ],
  MANAGER: [
    'org.view',
    'org.balance',
    'locations.manage',
    'locations.view_all',
    'members.view',
    'members.manage',
    'sales.create',
  ],
  // A cashier sees its own location only, never the balance or the other members; it can ask for
  // a payment there and see that location's expected and confirmed payments.
  CASHIER: ['org.view', 'sales.create'],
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
