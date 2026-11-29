import { describe, expect, it } from 'vitest';
import { SimulatedNotificationConnector } from './notification.connector.js';

const silent = { info: () => undefined, warn: () => undefined };

describe('SimulatedNotificationConnector', () => {
  it('is flagged as a simulation', () => {
    expect(new SimulatedNotificationConnector('development', silent).simulation).toBe(true);
  });

  it('refuses to start in production', () => {
    expect(() => new SimulatedNotificationConnector('production', silent)).toThrow(/production/);
  });
});
