import { describe, expect, it } from 'vitest';
import { can, canManageRole } from './roles.js';

describe('business roles', () => {
  it('keep the balance and the members away from cashiers', () => {
    expect(can('CASHIER', 'org.view')).toBe(true);
    expect(can('CASHIER', 'org.balance')).toBe(false);
    expect(can('CASHIER', 'members.view')).toBe(false);
    expect(can('CASHIER', 'locations.manage')).toBe(false);
    expect(can('MANAGER', 'org.balance')).toBe(true);
  });

  it('let every role ask for a payment', () => {
    for (const role of ['OWNER', 'MANAGER', 'CASHIER'] as const) {
      expect(can(role, 'sales.create')).toBe(true);
    }
  });

  it('let every role prepare a refund, and only owners and managers approve one', () => {
    for (const role of ['OWNER', 'MANAGER', 'CASHIER'] as const) {
      expect(can(role, 'refunds.prepare')).toBe(true);
    }
    expect(can('OWNER', 'refunds.approve')).toBe(true);
    expect(can('MANAGER', 'refunds.approve')).toBe(true);
    expect(can('CASHIER', 'refunds.approve')).toBe(false);
  });

  it('let every role serve cash, and keep liquidity and the agent licence away from operators', () => {
    for (const role of ['OWNER', 'MANAGER', 'CASHIER'] as const) {
      expect(can(role, 'cash.operate')).toBe(true);
    }
    expect(can('OWNER', 'agent.manage')).toBe(true);
    expect(can('MANAGER', 'agent.manage')).toBe(false);
    for (const p of ['liquidity.request', 'liquidity.approve', 'tills.review'] as const) {
      expect(can('MANAGER', p)).toBe(true);
      expect(can('CASHIER', p)).toBe(false);
    }
  });

  it('let owners manage every role and managers only cashiers', () => {
    expect(canManageRole('OWNER', 'OWNER')).toBe(true);
    expect(canManageRole('MANAGER', 'CASHIER')).toBe(true);
    expect(canManageRole('MANAGER', 'MANAGER')).toBe(false);
    expect(canManageRole('MANAGER', 'OWNER')).toBe(false);
    expect(canManageRole('CASHIER', 'CASHIER')).toBe(false);
  });
});
