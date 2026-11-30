import { afterAll, describe, expect, it, vi } from 'vitest';
import { stdoutLog } from '../../../services/workers/src/log.js';
import { SimulatedNotificationConnector } from '../../../services/workers/src/notification.connector.js';
import {
  BANK_KEY,
  bearer,
  GOOD_PIN,
  LINK_KEY,
  login,
  PEPPER,
  signUpActive,
  useApi,
} from './harness.js';
import { fund, order, pay, quote, verifyPin } from './payments-harness.js';

/**
 * TC-F07 (spec ch. 16, 25): the real log output of the API and the workers, captured while the
 * most sensitive flows run, holds no secret: no PIN, pepper or key, no session token, no backup
 * code, no identity document number. Capture starts before the API boots, so its own start-up
 * lines are scanned too.
 */
const captured: string[] = [];
const tap = (stream: NodeJS.WriteStream) => {
  const write = stream.write.bind(stream);
  return vi.spyOn(stream, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
    captured.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString());
    return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
  }));
};
const spies = [tap(process.stdout), tap(process.stderr)];
const console_ = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
  vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
    captured.push(args.map(String).join(' '));
  }),
);
afterAll(() => [...spies, ...console_].forEach((s) => s.mockRestore()));

const { ctx, http } = useApi();
const NEW_PIN = '205847';
const WRONG_PIN = '730194';
const DOCUMENT = 'CM-0012345678';

describe('log output (TC-F07)', () => {
  it('holds no secret after sign-up, login, payments, PIN failures and changes, and an export', async () => {
    const [payer, payee] = await Promise.all([signUpActive(http), signUpActive(http)]);
    await fund(ctx.owner, payer.accountId!, 100_000n);
    await login(http, payer.authenticator);
    expect((await pay(http, payer, payee, '2500')).res.status).toBe(201);

    // A wrong PIN on a payment and on a closure request; a PIN change.
    const q = await quote(http, payer, payee, '1000');
    const orderId = await order(http, payer, q.quote_id);
    expect((await verifyPin(http, payer, orderId, WRONG_PIN)).status).toBe(422);
    await http()
      .post(`/v1/accounts/${payer.accountId}/closure`)
      .set(bearer(payer.accessToken))
      .send({ pin: WRONG_PIN });
    await http()
      .post('/v1/security/pin/change')
      .set(bearer(payee.accessToken))
      .send({ current_pin: GOOD_PIN, new_pin: NEW_PIN, new_pin_confirmation: NEW_PIN })
      .expect(200);
    await http().get('/v1/privacy/export').set(bearer(payer.accessToken)).expect(200);
    // Malformed and unauthorized calls take the error paths.
    await http().post('/v1/payment-quotes').set(bearer(payer.accessToken)).send('{"broken"');
    await http()
      .get('/v1/accounts')
      .set(bearer(`${payer.accessToken}x`))
      .expect(401);

    // The workers' notifications for these people, through the real worker logger.
    const events = await ctx.owner.query<{
      id: string;
      topic: string;
      aggregate_type: string;
      aggregate_id: string;
      payload: Record<string, unknown>;
    }>(
      `SELECT id::text, topic, aggregate_type, aggregate_id, payload FROM app.outbox_events
        WHERE aggregate_id IN (SELECT user_id::text FROM app.payment_accounts WHERE id = ANY ($1))
           OR payload::text LIKE ANY ($2)`,
      [
        [payer.accountId, payee.accountId],
        [payer.accountId, payee.accountId, orderId].map((id) => `%${id}%`),
      ],
    );
    expect(events.rows.length).toBeGreaterThan(0);
    const notifier = new SimulatedNotificationConnector('test', stdoutLog);
    for (const e of events.rows) {
      await notifier.send({
        id: e.id,
        topic: e.topic,
        aggregateType: e.aggregate_type,
        aggregateId: e.aggregate_id,
        payload: e.payload,
      });
    }
    stdoutLog.warn('biller did not confirm; left pending for reconciliation', {
      invoice_payment_id: orderId,
    });

    const text = captured.join('\n');
    // The capture works: the API's start-up warning and the worker lines are in it.
    expect(text).toContain('SIMULATION');
    expect(text).toContain('left pending for reconciliation');

    const secrets: Record<string, string> = {
      pin: GOOD_PIN,
      new_pin: NEW_PIN,
      wrong_pin: WRONG_PIN,
      pepper: PEPPER,
      payment_link_key: LINK_KEY,
      bank_key: BANK_KEY,
      document_number: DOCUMENT,
      document_digits: DOCUMENT.slice(3),
    };
    for (const u of [payer, payee]) {
      secrets[`access_token_${u.accountId}`] = u.accessToken;
      secrets[`refresh_token_${u.accountId}`] = u.refreshToken;
      (u.backupCodes ?? []).forEach((c, i) => (secrets[`backup_code_${i}_${u.accountId}`] = c));
    }
    const found = Object.entries(secrets)
      .filter(([, value]) => value && text.includes(value))
      .map(([name]) => name);
    expect(found).toEqual([]);
    // Shapes of secrets, whatever their value: bearer headers, JWTs, PIN verifiers.
    expect(text).not.toMatch(/Bearer\s+\S{8,}/i);
    expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/);
    expect(text).not.toMatch(/\$argon2(id|i|d)\$/);
    expect(text).not.toMatch(/"(pin|new_pin|current_pin|pin_confirmation)"\s*:/);
  });
});
