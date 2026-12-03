import { beforeAll, describe, expect, it } from 'vitest';
import { bearer, signUpActive, useApi, type SignedUpUser } from './harness.js';
import { decideCase, openCase, queue, seedStaff, type StaffUser } from './ops-harness.js';
import { fund, idem, pay } from './payments-harness.js';

/** Support cases from any operation (spec ch. 23 "Assistance client", ADR-0023). */
const { ctx, http } = useApi();
let support: StaffUser;
let finance: StaffUser;
let auditor: StaffUser;

beforeAll(async () => {
  [support, finance, auditor] = await Promise.all([
    seedStaff(http, ctx.owner, ['SUPPORT']),
    seedStaff(http, ctx.owner, ['FINANCE']),
    seedStaff(http, ctx.owner, ['AUDITOR']),
  ]);
});

function openSupport(user: SignedUpUser, body: object) {
  return http().post('/v1/support-cases').set(bearer(user.accessToken)).set(idem()).send(body);
}

async function paid() {
  const payer = await signUpActive(http);
  const payee = await signUpActive(http);
  await fund(ctx.owner, payer.accountId!, 50_000n);
  const { orderId, res } = await pay(http, payer, payee, '5000');
  expect(res.body.status).toBe('COMPLETED');
  return { payer, payee, orderId };
}

describe('support cases', () => {
  it('the payer or the payee asks about a payment; support sees that payment only, logged', async () => {
    const { payer, payee, orderId } = await paid();
    const mine = await openSupport(payer, {
      subject_kind: 'PAYMENT',
      subject_id: orderId,
      topic: 'STATUS',
      message: 'Le bénéficiaire dit ne rien avoir reçu',
    }).expect(201);
    expect(mine.body).toMatchObject({
      status: 'OPEN',
      subject_kind: 'PAYMENT',
      messages: [{ from: 'ME', body: 'Le bénéficiaire dit ne rien avoir reçu' }],
      never_asked: ['PIN', 'WITHDRAWAL_CODE', 'BACKUP_CODE'],
      response_time: { status: 'NOT_CONFIGURED' },
    });
    // The payee may ask about a payment received.
    await openSupport(payee, {
      subject_kind: 'PAYMENT',
      subject_id: orderId,
      topic: 'RECEIPT',
      message: 'Je voudrais un justificatif',
    }).expect(201);
    // A stranger cannot name it.
    const stranger = await signUpActive(http);
    await openSupport(stranger, {
      subject_kind: 'PAYMENT',
      subject_id: orderId,
      topic: 'STATUS',
      message: 'Ce paiement ?',
    }).expect(404);
    await http()
      .get(`/v1/support-cases/${mine.body.support_case_id}`)
      .set(bearer(stranger.accessToken))
      .expect(404);

    const id = mine.body.support_case_id as string;
    await queue(http, finance, 'support').expect(403);
    const list = await queue(http, support, 'support').expect(200);
    const item = list.body.items.find((i: { case_id: string }) => i.case_id === id);
    expect(item).toMatchObject({ case_type: 'SUPPORT', label: 'STATUS:PAYMENT' });
    expect(JSON.stringify(list.body)).not.toContain(payer.accountNumber);

    await decideCase(http, support, 'support', id, 'REPLY', 'Trop tôt').expect(409);
    await decideCase(http, support, 'support', id, 'TAKE', 'Je regarde').expect(201);
    const opened = await openCase(http, support, 'support', id).expect(200);
    expect(opened.body.details.subject).toMatchObject({
      operation_type: 'INTERNAL_TRANSFER',
      status: 'COMPLETED',
      principal_minor: '5000',
      sent_by_customer: true,
    });
    expect(opened.body.allowed_decisions).toEqual(['REPLY', 'CLOSE']);
    const { rows } = await ctx.owner.query<{ purpose: string }>(
      `SELECT purpose FROM app.staff_access_log WHERE staff_user_id = $1 AND case_id = $2`,
      [support.userId, id],
    );
    expect(rows.map((r) => r.purpose)).toContain('CASE_REVIEW');

    await decideCase(
      http,
      support,
      'support',
      id,
      'REPLY',
      'Le paiement est terminé : le bénéficiaire a été crédité.',
    ).expect(201);
    const answered = await http()
      .get(`/v1/support-cases/${id}`)
      .set(bearer(payer.accessToken))
      .expect(200);
    expect(answered.body.status).toBe('ANSWERED');
    expect(answered.body.messages.map((m: { from: string }) => m.from)).toEqual(['ME', 'SUPPORT']);
    expect(JSON.stringify(answered.body)).not.toContain(support.userId);

    const back = await http()
      .post(`/v1/support-cases/${id}/messages`)
      .set(bearer(payer.accessToken))
      .send({ message: 'Merci, il confirme maintenant' })
      .expect(201);
    expect(back.body.status).toBe('IN_PROGRESS');

    await decideCase(http, auditor, 'support', id, 'CLOSE', 'Clos').expect(403);
    await decideCase(http, support, 'support', id, 'CLOSE', 'Question réglée').expect(201);
    await http()
      .post(`/v1/support-cases/${id}/messages`)
      .set(bearer(payer.accessToken))
      .send({ message: 'Encore une chose' })
      .expect(409);
    await decideCase(http, support, 'support', id, 'REPLY', 'Après fermeture').expect(409);
  });

  it('a general question names no operation; the database keeps cases and messages', async () => {
    const user = await signUpActive(http);
    await openSupport(user, {
      subject_kind: 'NONE',
      subject_id: '00000000-0000-4000-8000-000000000000',
      topic: 'ACCOUNT',
      message: 'Question générale',
    }).expect(400);
    const res = await openSupport(user, {
      subject_kind: 'NONE',
      topic: 'ACCOUNT',
      message: 'Comment changer mon appareil ?',
    }).expect(201);
    const id = res.body.support_case_id as string;
    await expect(
      ctx.owner.query(`UPDATE app.support_cases SET topic = 'OTHER' WHERE id = $1`, [id]),
    ).rejects.toThrow(/SUPPORT_CASE_IMMUTABLE/);
    await expect(
      ctx.owner.query(`DELETE FROM app.support_messages WHERE case_id = $1`, [id]),
    ).rejects.toThrow();
    // Closing needs a recorded support decision.
    await expect(
      ctx.owner.query(
        `UPDATE app.support_cases SET status = 'CLOSED', closed_at = now() WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow(/APPROVAL_REQUIRED/);
    const list = await http().get('/v1/support-cases').set(bearer(user.accessToken)).expect(200);
    expect(list.body.support_cases).toHaveLength(1);
  });

  it('at most 5 cases not closed per person', async () => {
    const user = await signUpActive(http);
    for (let n = 0; n < 5; n++) {
      await openSupport(user, {
        subject_kind: 'NONE',
        topic: 'OTHER',
        message: `Question ${n}`,
      }).expect(201);
    }
    const sixth = await openSupport(user, {
      subject_kind: 'NONE',
      topic: 'OTHER',
      message: 'Une de trop',
    }).expect(409);
    expect(sixth.body.error.details.reason).toBe('TOO_MANY_OPEN_CASES');
  });
});
