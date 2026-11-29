import type pg from 'pg';
import { expect } from 'vitest';
import { bearer, type Http, signUpActive, type SignedUpUser } from './harness.js';
import { authorize, fund, idem, order, proofs } from './payments-harness.js';

export const EXIT_TERMS =
  'Sortie possible après avoir reçu son tour et payé tous les tours restants.';

/** Today in Africa/Douala, as the API counts business dates. */
export async function today(owner: pg.Pool): Promise<string> {
  const { rows } = await owner.query<{ d: string }>(
    "SELECT ((now() AT TIME ZONE 'Africa/Douala')::date)::text AS d",
  );
  return rows[0]!.d;
}

export function createGroup(http: Http, user: SignedUpUser, name = 'Tontine du quartier') {
  return http()
    .post('/v1/groups')
    .set(bearer(user.accessToken))
    .send({ name, currency: 'XAF', payment_account_id: user.accountId });
}

export function invite(
  http: Http,
  user: SignedUpUser,
  groupId: string,
  who: SignedUpUser,
  role = 'MEMBER',
) {
  return http()
    .post(`/v1/groups/${groupId}/invitations`)
    .set(bearer(user.accessToken))
    .send({ account_number: who.accountNumber, role });
}

export function join(http: Http, user: SignedUpUser, groupId: string) {
  return http()
    .post(`/v1/groups/${groupId}/join`)
    .set(bearer(user.accessToken))
    .send({ payment_account_id: user.accountId });
}

export async function groupView(http: Http, user: SignedUpUser, groupId: string) {
  const res = await http().get(`/v1/groups/${groupId}`).set(bearer(user.accessToken)).expect(200);
  return res.body;
}

export function proposeRules(
  http: Http,
  user: SignedUpUser,
  groupId: string,
  rules: {
    contribution_minor?: string;
    frequency?: string;
    start_date: string;
    exit_terms?: string;
    payout_order: string[];
  },
) {
  return http()
    .post(`/v1/groups/${groupId}/rule-versions`)
    .set(bearer(user.accessToken))
    .send({ contribution_minor: '10000', frequency: 'WEEKLY', exit_terms: EXIT_TERMS, ...rules });
}

export async function consent(http: Http, user: SignedUpUser, groupId: string) {
  const view = await groupView(http, user, groupId);
  return http()
    .post(`/v1/groups/${groupId}/consents`)
    .set(bearer(user.accessToken))
    .send({ version_no: view.pending_rules.version_no, rules_hash: view.pending_rules.rules_hash });
}

export async function schedules(http: Http, user: SignedUpUser, groupId: string) {
  const res = await http()
    .get(`/v1/groups/${groupId}/schedules`)
    .set(bearer(user.accessToken))
    .expect(200);
  return res.body.rounds as Array<{
    schedule_id: string;
    round_no: number;
    status: string;
    open: boolean;
    amount_minor: string;
    due_on: string;
    collected_minor: string;
    beneficiary: { membership_id: string; display_name: string; is_me: boolean };
    contributions: Array<{
      contribution_id: string | null;
      status: string;
      can_pay: boolean;
      member: { is_me: boolean };
    }>;
  }>;
}

/** The caller's own contribution in a round. */
export async function myContribution(
  http: Http,
  user: SignedUpUser,
  groupId: string,
  roundNo: number,
) {
  const round = (await schedules(http, user, groupId)).find((r) => r.round_no === roundNo)!;
  return round.contributions.find((c) => c.member.is_me)!;
}

/**
 * A group whose cycle has started: the first user created it and is its only responsible; every
 * member joined and accepted rules paying round k to member k, weekly, from today.
 */
export async function startedGroup(
  http: Http,
  owner: pg.Pool,
  n = 3,
  amount = '10000',
): Promise<{ groupId: string; users: SignedUpUser[]; memberships: string[] }> {
  const users: SignedUpUser[] = [];
  for (let i = 0; i < n; i++) users.push(await signUpActive(http));
  const created = await createGroup(http, users[0]!);
  expect(created.status).toBe(201);
  const groupId = created.body.group_id as string;
  for (const u of users.slice(1)) {
    await invite(http, users[0]!, groupId, u).expect(201);
    await join(http, u, groupId).expect(200);
  }
  const memberships: string[] = [];
  for (const u of users)
    memberships.push((await groupView(http, u, groupId)).my_membership.membership_id);
  await proposeRules(http, users[0]!, groupId, {
    contribution_minor: amount,
    start_date: await today(owner),
    payout_order: memberships,
  }).expect(201);
  for (const u of users.slice(1)) expect((await consent(http, u, groupId)).status).toBe(201);
  const view = await groupView(http, users[0]!, groupId);
  expect(view.status).toBe('ACTIVE');
  for (const u of users) await fund(owner, u.accountId!, 200000n);
  return { groupId, users, memberships };
}

export function contributionQuote(http: Http, user: SignedUpUser, contributionId: string) {
  return http()
    .post('/v1/contribution-quotes')
    .set(bearer(user.accessToken))
    .set(idem())
    .send({ contribution_id: contributionId });
}

/** Quote → order → PIN → passkey → authorization, for the caller's own contribution. */
export async function payContribution(http: Http, user: SignedUpUser, contributionId: string) {
  const q = await contributionQuote(http, user, contributionId);
  expect(q.status).toBe(201);
  const orderId = await order(http, user, q.body.quote_id as string);
  const res = await authorize(http, user, orderId, await proofs(http, user, orderId));
  return { quote: q.body, orderId, res };
}

/** Opens a round now, as if its opening date had come (the worker reads dates, not a clock). */
export async function openRound(owner: pg.Pool, groupId: string, roundNo: number) {
  await owner.query(
    `UPDATE app.contribution_schedules SET opens_on = (now() AT TIME ZONE 'Africa/Douala')::date
      WHERE group_id = $1 AND round_no = $2`,
    [groupId, roundNo],
  );
}
