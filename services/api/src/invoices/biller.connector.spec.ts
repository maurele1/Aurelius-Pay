import { describe, expect, it } from 'vitest';
import { SimulatedBillerConnector } from './biller.connector.js';

const elec = { code: 'SIM_ELECTRICITY', category: 'ELECTRICITY' as const };
const health = { code: 'SIM_HEALTH', category: 'HEALTH' as const };

describe('SimulatedBillerConnector', () => {
  it('is flagged as a simulation and refuses production', () => {
    expect(new SimulatedBillerConnector({ appEnv: 'development' }).simulation).toBe(true);
    expect(() => new SimulatedBillerConnector({ appEnv: 'production' })).toThrow(/production/);
  });

  it('answers the same invoice for the same reference', async () => {
    const c = new SimulatedBillerConnector({ appEnv: 'test' });
    const a = await c.lookup(elec, 'CPT-2026-11');
    expect(a).toEqual(await c.lookup(elec, 'CPT-2026-11'));
    expect(a!.amountMinor >= 1000n && a!.amountMinor <= 25000n).toBe(true);
    expect(a!.allowPartial).toBe(false);
  });

  it('follows the scenario references', async () => {
    const c = new SimulatedBillerConnector({ appEnv: 'test' });
    expect(await c.lookup(elec, 'UNKNOWN-1')).toBeNull();
    expect((await c.lookup(elec, 'INV-1-A15000'))!.amountMinor).toBe(15000n);
    expect((await c.lookup(elec, 'PARTIAL-1'))!.allowPartial).toBe(true);
    expect((await c.lookup(health, 'FULL-1'))!.allowPartial).toBe(false);
  });

  it('keeps medical details private to the issuer', async () => {
    const c = new SimulatedBillerConnector({ appEnv: 'test' });
    const bill = await c.lookup(health, 'DOSSIER-77');
    expect(bill!.privateDetails).not.toBeNull();
    expect(bill!.publicLabel).toBe('DOSSIER-77');
  });
});
