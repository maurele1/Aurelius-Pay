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
  | 'sales.create'
  | 'refunds.prepare'
  | 'refunds.approve'
  // Agents (spec ch. 4, 11; ADR-0008): OWNER = agent owner, MANAGER = agent supervisor,
  // CASHIER = operator of one point.
  | 'agent.manage'
  | 'cash.operate'
  | 'liquidity.request'
  | 'liquidity.approve'
  | 'tills.review';

const PERMISSIONS: Record<OrgRole, readonly OrgPermission[]> = {
  OWNER: [
    'org.view',
    'org.balance',
    'locations.manage',
    'locations.view_all',
    'members.view',
    'members.manage',
    'sales.create',
    'refunds.prepare',
    'refunds.approve',
    'agent.manage',
    'cash.operate',
    'liquidity.request',
    'liquidity.approve',
    'tills.review',
  ],
  MANAGER: [
    'org.view',
    'org.balance',
    'locations.manage',
    'locations.view_all',
    'members.view',
    'members.manage',
    'sales.create',
    'refunds.prepare',
    'refunds.approve',
    'cash.operate',
    'liquidity.request',
    'liquidity.approve',
    'tills.review',
  ],
  // A cashier sees its own location only, never the balance or the other members; it can ask for
  // a payment there, see that location's expected and confirmed payments, and prepare a refund of
  // one of them, which an owner or a manager approves (ADR-0007).
  // At an agent point, the cashier is the operator: it opens its own till and serves deposits at
  // its point, never sees the float, never asks for or approves liquidity.
  CASHIER: ['org.view', 'sales.create', 'refunds.prepare', 'cash.operate'],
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
