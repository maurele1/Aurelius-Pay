import { describe, expect, it } from 'vitest';
import {
  consent,
  contributionQuote,
  createGroup,
  groupView,
  invite,
  join,
  myContribution,
  openRound,
  payContribution,
  proposeRules,
  schedules,
  startedGroup,
  today,
} from './groups-harness.js';
import { bearer, signUpActive, useApi } from './harness.js';
import { authorize, balanceOf, idem, order, proofs } from './payments-harness.js';

/** Phase 7 part 3 (ADR-0012): rotating tontines with fixed contributions, DIRECT mode. */
const { ctx, http } = useApi();

describe('a tontine from creation to its last round', () => {
  it('starts only when every member accepted the rules, then pays each round to its beneficiary', async () => {
    const [a, b, c] = [
      await signUpActive(http),
      await signUpActive(http),
      await signUpActive(http),
    ];
    const created = await createGroup(http, a);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      status: 'FORMING',
      holding_mode: 'DIRECT',
      kind: 'ROTATING_FIXED',
      my_membership: { role: 'RESPONSIBLE', status: 'ACTIVE' },
    });
    const groupId = created.body.group_id as string;
    await invite(http, a, groupId, b).expect(201);
    await invite(http, a, groupId, c).expect(201);
    // An invited person sees the group and its responsible, not yet the other members.
    const invited = await groupView(http, b, groupId);
    expect(invited.my_membership.status).toBe('INVITED');
    expect(invited.members).toHaveLength(1);
    await http().get(`/v1/groups/${groupId}/schedules`).set(bearer(b.accessToken)).expect(404);
    // Rules wait until every invited person has answered.
    const early = await proposeRules(http, a, groupId, {
      start_date: await today(ctx.owner),
      payout_order: [],
    });
    expect(early.status).toBe(400);
    await join(http, b, groupId).expect(200);
    await join(http, c, groupId).expect(200);
    const ids = [];
    for (const u of [a, b, c])
      ids.push((await groupView(http, u, groupId)).my_membership.membership_id);

    const proposed = await proposeRules(http, a, groupId, {
      start_date: await today(ctx.owner),
      payout_order: ids,
    });
    expect(proposed.status).toBe(201);
    expect(proposed.body).toMatchObject({
      status: 'FORMING',
      active_rules: null,
      pending_rules: { version_no: 1, accepted_by_me: true, accepted_count: 1, member_count: 3 },
    });
    // A consent names the exact rules shown.
    const stale = await http()
      .post(`/v1/groups/${groupId}/consents`)
      .set(bearer(b.accessToken))
      .send({ version_no: 1, rules_hash: '0'.repeat(64) });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('QUOTE_CHANGED');
    expect((await consent(http, b, groupId)).status).toBe(201);
    expect((await groupView(http, a, groupId)).status).toBe('FORMING');
    const last = await consent(http, c, groupId);
    expect(last.status).toBe(201);
    expect(last.body).toMatchObject({ status: 'ACTIVE', pending_rules: null });
    expect(last.body.active_rules).toMatchObject({ version_no: 1, contribution_minor: '10000' });
    // Nobody joins once the cycle has started.
    const late = await invite(http, a, groupId, await signUpActive(http));
    expect(late.status).toBe(409);
    expect(late.body.error.details.reason).toBe('CYCLE_STARTED');

    const { fund } = await import('./payments-harness.js');
    for (const u of [a, b, c]) await fund(ctx.owner, u.accountId!, 100000n);
    const rounds = await schedules(http, b, groupId);
    expect(rounds.map((r) => [r.round_no, r.beneficiary.membership_id, r.open])).toEqual([
      [1, ids[0], true],
      [2, ids[1], false],
      [3, ids[2], false],
    ]);
    // The beneficiary does not pay themselves; other members' dues carry no id.
    expect(rounds[0]!.contributions).toHaveLength(2);
    expect(rounds[0]!.contributions.filter((x) => x.contribution_id !== null)).toHaveLength(1);

    const aBefore = (await balanceOf(http, a)).available;
    for (const u of [b, c]) {
      const mine = await myContribution(http, u, groupId, 1);
      const paid = await payContribution(http, u, mine.contribution_id!);
      expect(paid.res.status).toBe(201);
      expect(paid.quote).toMatchObject({
        operation_type: 'GROUP_CONTRIBUTION',
        principal_minor: '10000',
        // FICTIONAL pricing of a transfer: 1 % fee, 10 % tax on the fee, paid by the member.
        fee_minor: '100',
        tax_total_minor: '10',
        total_debit_minor: '10110',
        contribution: { round_no: 1 },
        simulation: true,
      });
      expect((await balanceOf(http, u)).available).toBe(100000n - 10110n);
    }
    expect((await balanceOf(http, a)).available).toBe(aBefore + 20000n);
    const after1 = await schedules(http, a, groupId);
    expect(after1[0]).toMatchObject({ status: 'COMPLETED', collected_minor: '20000' });

    // Round 2 is not open yet; then it is, and so is round 3.
    const notYet = await contributionQuote(
      http,
      a,
      (await myContribution(http, a, groupId, 2)).contribution_id!,
    );
    expect(notYet.status).toBe(409);
    expect(notYet.body.error.details.reason).toBe('NOT_OPEN_YET');
    for (const round of [2, 3]) {
      await openRound(ctx.owner, groupId, round);
      for (const u of [a, b, c]) {
        const mine = (await schedules(http, u, groupId))
          .find((r) => r.round_no === round)!
          .contributions.find((x) => x.member.is_me);
        if (!mine) continue; // the beneficiary of this round
        expect((await payContribution(http, u, mine.contribution_id!)).res.status).toBe(201);
      }
    }
    const done = await groupView(http, c, groupId);
    expect(done.status).toBe('COMPLETED');
    // Each member received 20 000 once and paid 2 × 10 110.
    for (const u of [a, b, c]) {
      expect((await balanceOf(http, u)).available).toBe(100000n + 20000n - 2n * 10110n);
    }
  });

  it('never lets a responsible pay for, or debit, a member (TC-D09)', async () => {
    const { groupId, users } = await startedGroup(http, ctx.owner);
    const [a, b] = users;
    const theirs = await myContribution(http, b!, groupId, 1);
    // Someone else's contribution looks like none at all.
    const refused = await contributionQuote(http, a!, theirs.contribution_id!);
    expect(refused.status).toBe(404);
    // The member's own quote cannot be turned into an order by someone else.
    const q = await contributionQuote(http, b!, theirs.contribution_id!);
    const other = await http()
      .post('/v1/payment-orders')
      .set(bearer(a!.accessToken))
      .set(idem())
      .send({ quote_id: q.body.quote_id });
    expect(other.status).toBe(404);
    // A responsible is a member like the others in the money: nothing debits b without b's PIN.
    expect((await balanceOf(http, b!)).available).toBe(200000n);
  });

  it('counts a contribution once, even when paid again after a network cut', async () => {
    const { groupId, users } = await startedGroup(http, ctx.owner);
    const b = users[1]!;
    const mine = await myContribution(http, b, groupId, 1);
    const first = await payContribution(http, b, mine.contribution_id!);
    expect(first.res.status).toBe(201);
    // The app retried from scratch: a new quote is refused, the payment stays single.
    const again = await contributionQuote(http, b, mine.contribution_id!);
    expect(again.status).toBe(409);
    expect(again.body.error.details.reason).toBe('ALREADY_PAID');
    expect((await balanceOf(http, b)).available).toBe(200000n - 10110n);
  });

  it('refuses a second order for a contribution already paid by another one', async () => {
    const { groupId, users } = await startedGroup(http, ctx.owner);
    const b = users[1]!;
    const mine = await myContribution(http, b, groupId, 1);
    // Two quotes and two orders prepared before either was paid.
    const q1 = await contributionQuote(http, b, mine.contribution_id!);
    const q2 = await contributionQuote(http, b, mine.contribution_id!);
    const o1 = await order(http, b, q1.body.quote_id as string);
    const o2 = await order(http, b, q2.body.quote_id as string);
    expect((await authorize(http, b, o1, await proofs(http, b, o1))).status).toBe(201);
    const second = await authorize(http, b, o2, await proofs(http, b, o2));
    expect(second.status).toBe(409);
    expect(second.body.error.details.reason).toBe('ALREADY_PAID');
    expect((await balanceOf(http, b)).available).toBe(200000n - 10110n);
  });
});

describe('reminders and lateness (TC-D08)', () => {
  it('reminds and marks late, and never debits anyone', async () => {
    const { groupId, users } = await startedGroup(http, ctx.owner);
    const b = users[1]!;
    const mine = await myContribution(http, b, groupId, 1);
    // Round 1 was due yesterday.
    await ctx.owner.query(
      `UPDATE app.contribution_schedules
          SET opens_on = (now() AT TIME ZONE 'Africa/Douala')::date - 3,
              due_on = (now() AT TIME ZONE 'Africa/Douala')::date - 1
        WHERE group_id = $1 AND round_no = 1`,
      [groupId],
    );
    const before = await Promise.all(users.map((u) => balanceOf(http, u)));
    const run = await ctx.owner.query('SELECT * FROM app.run_group_schedules(2)');
    expect(run.rows[0].late).toBeGreaterThanOrEqual(2);
    const events = await ctx.owner.query<{ topic: string }>(
      'SELECT topic FROM app.outbox_events WHERE aggregate_id = $1 ORDER BY id',
      [mine.contribution_id],
    );
    expect(events.rows.map((e) => e.topic)).toEqual([
      'group.contribution_called',
      'group.contribution_reminder',
      'group.contribution_late',
    ]);
    // Run twice: nothing more is sent, nothing is debited.
    await ctx.owner.query('SELECT * FROM app.run_group_schedules(2)');
    const again = await ctx.owner.query(
      'SELECT count(*)::int AS n FROM app.outbox_events WHERE aggregate_id = $1',
      [mine.contribution_id],
    );
    expect(again.rows[0].n).toBe(3);
    const after = await Promise.all(users.map((u) => balanceOf(http, u)));
    expect(after).toEqual(before);
    // LATE is visible to the group, and the member can still pay it themselves.
    const round = (await schedules(http, users[0]!, groupId))[0]!;
    expect(round.contributions.map((x) => x.status)).toEqual(['LATE', 'LATE']);
    expect((await payContribution(http, b, mine.contribution_id!)).res.status).toBe(201);
    expect((await myContribution(http, b, groupId, 1)).status).toBe('PAID');
  });
});

describe('changing the rules and the beneficiaries', () => {
  it('a new amount applies to rounds not yet open, once every member accepted it', async () => {
    const { groupId, users, memberships } = await startedGroup(http, ctx.owner);
    const [a, b, c] = users;
    const fixed = await proposeRules(http, a!, groupId, {
      frequency: 'MONTHLY',
      start_date: await today(ctx.owner),
      payout_order: memberships,
    });
    expect(fixed.status).toBe(400);
    expect(fixed.body.error.details.reason).toBe('RULE_FIXED_DURING_CYCLE');
    const view = await groupView(http, a!, groupId);
    const changed = await proposeRules(http, a!, groupId, {
      contribution_minor: '12000',
      start_date: view.active_rules.start_date,
      payout_order: memberships,
    });
    expect(changed.status).toBe(201);
    // Not applied before everyone accepted.
    expect((await schedules(http, a!, groupId)).map((r) => r.amount_minor)).toEqual([
      '10000',
      '10000',
      '10000',
    ]);
    await consent(http, b!, groupId);
    await consent(http, c!, groupId);
    // Round 1 is open, so it keeps its amount; rounds 2 and 3 change.
    expect((await schedules(http, a!, groupId)).map((r) => r.amount_minor)).toEqual([
      '10000',
      '12000',
      '12000',
    ]);
    expect((await groupView(http, c!, groupId)).active_rules.version_no).toBe(2);
  });

  it('swaps two beneficiaries only with every required approval (TC-D10)', async () => {
    const { groupId, users, memberships } = await startedGroup(http, ctx.owner);
    const [a, b, c] = users;
    const proposed = await http()
      .post('/v1/distribution-proposals')
      .set(bearer(a!.accessToken))
      .send({ group_id: groupId, round_a: 2, round_b: 3, reason: 'Besoin urgent de Chantal' });
    expect(proposed.status).toBe(201);
    // One responsible: every member approves, the proposer already did.
    expect(proposed.body).toMatchObject({ status: 'PENDING', proposed_by_me: true });
    expect(proposed.body.approvals).toHaveLength(3);
    const id = proposed.body.distribution_proposal_id as string;
    // A member cannot propose; a decision is given once.
    const byMember = await http()
      .post('/v1/distribution-proposals')
      .set(bearer(b!.accessToken))
      .send({ group_id: groupId, round_a: 2, round_b: 3, reason: 'Je veux passer avant' });
    expect(byMember.status).toBe(403);
    const yes = await http()
      .post(`/v1/distribution-proposals/${id}/approvals`)
      .set(bearer(b!.accessToken))
      .send({ decision: 'APPROVE' });
    expect(yes.body.status).toBe('PENDING');
    expect((await schedules(http, a!, groupId)).map((r) => r.beneficiary.membership_id)).toEqual(
      memberships,
    );
    const twice = await http()
      .post(`/v1/distribution-proposals/${id}/approvals`)
      .set(bearer(b!.accessToken))
      .send({ decision: 'APPROVE' });
    expect(twice.status).toBe(409);
    const all = await http()
      .post(`/v1/distribution-proposals/${id}/approvals`)
      .set(bearer(c!.accessToken))
      .send({ decision: 'APPROVE' });
    expect(all.body.status).toBe('APPLIED');
    expect((await schedules(http, a!, groupId)).map((r) => r.beneficiary.membership_id)).toEqual([
      memberships[0],
      memberships[2],
      memberships[1],
    ]);

    // Round 1 is paid into: its beneficiary never changes.
    await payContribution(http, b!, (await myContribution(http, b!, groupId, 1)).contribution_id!);
    const paidRound = await http()
      .post('/v1/distribution-proposals')
      .set(bearer(a!.accessToken))
      .send({ group_id: groupId, round_a: 1, round_b: 2, reason: 'Changement de tour' });
    expect(paidRound.status).toBe(409);
    expect(paidRound.body.error.details.reason).toBe('ROUND_ALREADY_PAID');
  });

  it('a payment prepared before a swap is refused, never sent to the old beneficiary', async () => {
    const { groupId, users } = await startedGroup(http, ctx.owner);
    const [a, b, c] = users;
    await openRound(ctx.owner, groupId, 2);
    // a prepares the round-2 payment to b, then the beneficiaries of rounds 2 and 3 swap.
    const mine = await myContribution(http, a!, groupId, 2);
    const q = await contributionQuote(http, a!, mine.contribution_id!);
    const o = await order(http, a!, q.body.quote_id as string);
    const p = await http()
      .post('/v1/distribution-proposals')
      .set(bearer(a!.accessToken))
      .send({ group_id: groupId, round_a: 2, round_b: 3, reason: 'Échange de tours' });
    for (const u of [b!, c!]) {
      await http()
        .post(`/v1/distribution-proposals/${p.body.distribution_proposal_id}/approvals`)
        .set(bearer(u.accessToken))
        .send({ decision: 'APPROVE' })
        .expect(201);
    }
    const res = await authorize(http, a!, o, await proofs(http, a!, o));
    expect(res.status).toBe(409);
    expect(res.body.error.details.reason).toBe('RULES_CHANGED');
    expect((await balanceOf(http, a!)).available).toBe(200000n);
    expect((await balanceOf(http, b!)).available).toBe(200000n);
  });

  it('a rejected proposal changes nothing', async () => {
    const { groupId, users, memberships } = await startedGroup(http, ctx.owner);
    const [a, b] = users;
    const p = await http()
      .post('/v1/distribution-proposals')
      .set(bearer(a!.accessToken))
      .send({ group_id: groupId, round_a: 2, round_b: 3, reason: 'Échange de tours' });
    const no = await http()
      .post(`/v1/distribution-proposals/${p.body.distribution_proposal_id}/approvals`)
      .set(bearer(b!.accessToken))
      .send({ decision: 'REJECT' });
    expect(no.body.status).toBe('REJECTED');
    expect((await schedules(http, a!, groupId)).map((r) => r.beneficiary.membership_id)).toEqual(
      memberships,
    );
    const list = await http()
      .get(`/v1/groups/${groupId}/distribution-proposals`)
      .set(bearer(b!.accessToken))
      .expect(200);
    expect(list.body.proposals[0]).toMatchObject({ status: 'REJECTED', can_answer: false });
  });
});

describe('what a group shows', () => {
  it('shows short names and statuses, never a balance; outsiders see nothing', async () => {
    const { groupId, users } = await startedGroup(http, ctx.owner);
    const view = await groupView(http, users[1]!, groupId);
    expect(view.members.map((m: { display_name: string }) => m.display_name)).toEqual([
      'Test U.',
      'Test U.',
      'Test U.',
    ]);
    expect(JSON.stringify(view)).not.toMatch(/balance|available|account_number|AP[A-Z]{2}\d/);
    const rounds = JSON.stringify(await schedules(http, users[1]!, groupId));
    expect(rounds).not.toMatch(/balance|available|account_number/);
    const outsider = await signUpActive(http);
    await http().get(`/v1/groups/${groupId}`).set(bearer(outsider.accessToken)).expect(404);
    const mine = await http().get('/v1/groups').set(bearer(outsider.accessToken)).expect(200);
    expect(mine.body.groups).toEqual([]);
  });
});
