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

  it('let owners manage every role and managers only cashiers', () => {
    expect(canManageRole('OWNER', 'OWNER')).toBe(true);
    expect(canManageRole('MANAGER', 'CASHIER')).toBe(true);
    expect(canManageRole('MANAGER', 'MANAGER')).toBe(false);
    expect(canManageRole('MANAGER', 'OWNER')).toBe(false);
    expect(canManageRole('CASHIER', 'CASHIER')).toBe(false);
  });
});
