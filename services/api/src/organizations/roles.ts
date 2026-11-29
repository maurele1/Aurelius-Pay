/**
 * Business roles (spec ch. 4) and what each may do. Checked by the server on every request and
 * every object; the portal only hides what a role cannot use.
 */
export type OrgRole = 'OWNER' | 'MANAGER' | 'CASHIER' | 'PAYROLL_PREPARER' | 'PAYROLL_APPROVER';

export const ORG_ROLES: readonly OrgRole[] = [
  'OWNER',
  'MANAGER',
  'CASHIER',
  'PAYROLL_PREPARER',
  'PAYROLL_APPROVER',
];

export type OrgPermission =
  // The organization's own profile (name, status, account number), for every role.
  | 'org.profile'
  // The organization's sales side: locations, invoices, collections, agent points.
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
  | 'tills.review'
  // Payroll (spec ch. 4, 8; ADR-0011): only these roles ever see a salary.
  | 'payroll.view'
  | 'payroll.prepare'
  | 'payroll.approve'
  | 'funding.request';

const PERMISSIONS: Record<OrgRole, readonly OrgPermission[]> = {
  OWNER: [
    'org.profile',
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
    'payroll.view',
    'payroll.prepare',
    'payroll.approve',
    'funding.request',
  ],
  // A manager runs the shop or the agent network; it never sees a salary (TC-D11).
  MANAGER: [
    'org.profile',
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
  CASHIER: ['org.profile', 'org.view', 'sales.create', 'refunds.prepare', 'cash.operate'],
  // Payroll roles see the organization's profile and its payroll only, never its sales or the
  // customers who paid it. The preparer uploads and corrects; the approver approves and pays a
  // version someone else prepared. The owner may do either, never both on one version.
  PAYROLL_PREPARER: ['org.profile', 'payroll.view', 'payroll.prepare'],
  PAYROLL_APPROVER: ['org.profile', 'payroll.view', 'payroll.approve'],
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
