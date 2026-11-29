import { describe, expect, it } from 'vitest';
import { SimulatedKybConnector } from './kyb.connector.js';

describe('SimulatedKybConnector', () => {
  it('refuses to start in production', () => {
    expect(() => new SimulatedKybConnector({ appEnv: 'production' })).toThrow(/SIMULATION/);
  });

  it('approves a complete submission and says it is a simulation', async () => {
    const kyb = new SimulatedKybConnector({ appEnv: 'test' });
    await expect(
      kyb.check({ legalName: 'X', registrationNumber: 'RC1', country: 'CM', address: 'A' }),
    ).resolves.toEqual({ status: 'VERIFIED', simulation: true });
    await expect(
      kyb.check({ legalName: 'X', registrationNumber: '', country: 'CM', address: 'A' }),
    ).resolves.toEqual({ status: 'REJECTED', simulation: true });
  });
});
