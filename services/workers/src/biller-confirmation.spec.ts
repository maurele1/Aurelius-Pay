import { describe, expect, it } from 'vitest';
import { SimulatedBillerConfirmationConnector } from './biller-confirmation.js';

describe('SimulatedBillerConfirmationConnector', () => {
  it('is flagged as a simulation and refuses production', () => {
    expect(new SimulatedBillerConfirmationConnector('development').simulation).toBe(true);
    expect(() => new SimulatedBillerConfirmationConnector('production')).toThrow(/production/);
  });

  it('confirms, except a silent biller scenario', async () => {
    const c = new SimulatedBillerConfirmationConnector('test');
    const id = '0a1b2c3d-0000-4000-8000-000000000000';
    expect(await c.confirm({ reference: 'CPT-1', invoicePaymentId: id })).toEqual({
      confirmed: true,
      billerReference: 'SIM-0A1B2C3D',
    });
    expect(await c.confirm({ reference: 'NOCONFIRM-1', invoicePaymentId: id })).toEqual({
      confirmed: false,
    });
  });
});
