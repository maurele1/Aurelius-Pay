import { describe, expect, it } from 'vitest';
import { SimulatedKycConnector } from './kyc.connector.js';

describe('SimulatedKycConnector', () => {
  it('refuses to start in production', () => {
    expect(() => new SimulatedKycConnector({ appEnv: 'production' })).toThrow(/SIMULATION/);
  });

  it('flags every result as simulated', async () => {
    const kyc = new SimulatedKycConnector({ appEnv: 'test' });
    expect(kyc.simulation).toBe(true);
    await expect(
      kyc.check({
        userId: 'u',
        country: 'CM',
        documentType: 'PASSPORT',
        birthDate: '1990-01-01',
        documentNumber: 'CM0012345678',
      }),
    ).resolves.toEqual({ status: 'VERIFIED', simulation: true });
  });

  it('leaves a number ending in REVIEW to the compliance queue (simulation only)', async () => {
    const kyc = new SimulatedKycConnector({ appEnv: 'test' });
    await expect(
      kyc.check({
        userId: 'u',
        country: 'CM',
        documentType: 'PASSPORT',
        birthDate: '1990-01-01',
        documentNumber: 'CM0012REVIEW',
      }),
    ).resolves.toEqual({ status: 'PENDING', simulation: true });
  });
});
