import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { isValidAccountNumber } from '../accounts/account-number.js';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction, isUniqueViolation } from '../common/db.js';
import { sha256Hex, stableStringify } from '../common/stable-json.js';
import { displayName, maskAccountNumber } from '../payments/beneficiaries.service.js';
import { PaymentsService } from '../payments/payments.service.js';
import { enqueueOutbox } from '../payments/views.js';
import { PG_POOL } from '../tokens.js';
import { type Frequency, GROUPS_POLICY } from './groups.policy.js';

interface GroupRow {
  id: string;
  name: string;
  kind: string;
  currency: string;
  holding_mode: string;
  status: 'FORMING' | 'ACTIVE' | 'COMPLETED';
  created_by: string;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
}

interface MemberRow {
  id: string;
  group_id: string;
  user_id: string;
  payment_account_id: string | null;
  role: 'RESPONSIBLE' | 'MEMBER';
  status: 'INVITED' | 'ACTIVE' | 'DECLINED';
  invited_at: Date;
  joined_at: Date | null;
  given_name: string;
  family_name: string;
}

interface RuleRow {
  id: string;
  group_id: string;
  version_no: number;
  contribution_minor: string;
  frequency: Frequency;
  start_date: string;
  exit_terms: string;
  payout_order: string[];
  rules_hash: string;
  status: 'PROPOSED' | 'ACTIVE' | 'SUPERSEDED';
  proposed_by: string;
  activated_at: Date | null;
  created_at: Date;
}

interface ScheduleRow {
  id: string;
  group_id: string;
  round_no: number;
  rule_version_id: string;
  beneficiary_membership_id: string;
  amount_minor: string;
  opens_on: string;
  due_on: string;
  status: 'OPEN' | 'COMPLETED';
  completed_at: Date | null;
}

interface ContributionRow {
  id: string;
  schedule_id: string;
  group_id: string;
  membership_id: string;
  amount_minor: string;
  status: 'DUE' | 'LATE' | 'PAID';
  order_id: string | null;
  paid_at: Date | null;
}

interface ProposalRow {
  id: string;
  group_id: string;
  schedule_a_id: string;
  schedule_b_id: string;
  reason: string;
  proposed_by: string;
  required_approvers: string[];
  status: 'PENDING' | 'APPLIED' | 'REJECTED';
  decided_at: Date | null;
  created_at: Date;
}

export interface RulesInput {
  contributionMinor: bigint;
  frequency: Frequency;
  startDate: string;
  exitTerms: string;
  payoutOrder: string[];
}

/**
 * Dates are business dates of the group's country (app.group_today, migration 0025), as text
 * YYYY-MM-DD (never a client clock). A group takes its creator's country.
 */

/**
 * Rotating tontines with fixed contributions, DIRECT mode (spec ch. 10, ADR-0012): groups,
 * members, versioned rules accepted by every member, rounds, and contributions that each member
 * pays to the round's beneficiary with their own PIN. Nobody can pay for, or debit, a member.
 */
@Injectable()
export class GroupsService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly payments: PaymentsService,
    private readonly audit: AuditService,
  ) {}

  // ---- Groups --------------------------------------------------------------------------------

  async create(
    userId: string,
    input: { name: string; currency: string; paymentAccountId: string },
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      await this.ownActiveAccount(db, userId, input.paymentAccountId, input.currency);
      const g = await db.query<{ id: string }>(
        `INSERT INTO app.groups (name, kind, currency, holding_mode, status, created_by, country)
         SELECT $1, 'ROTATING_FIXED', $2, 'DIRECT', 'FORMING', $3, pa.country
           FROM app.payment_accounts pa WHERE pa.id = $4
         RETURNING id`,
        [input.name, input.currency, userId, input.paymentAccountId],
      );
      const id = g.rows[0]!.id;
      await db.query(
        `INSERT INTO app.group_memberships (group_id, user_id, payment_account_id, role, status,
           invited_by, joined_at)
         VALUES ($1, $2, $3, 'RESPONSIBLE', 'ACTIVE', $2, now())`,
        [id, userId, input.paymentAccountId],
      );
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'GROUP_CREATED',
          objectType: 'group',
          objectId: id,
          correlationId,
        },
        db,
      );
      return this.view(db, userId, id);
    });
  }

  async list(userId: string) {
    const { rows } = await this.pool.query<{ group_id: string }>(
      `SELECT m.group_id FROM app.group_memberships m JOIN app.groups g ON g.id = m.group_id
        WHERE m.user_id = $1 AND m.status IN ('ACTIVE', 'INVITED')
        ORDER BY g.created_at DESC, g.id`,
      [userId],
    );
    const groups = [];
    for (const r of rows) groups.push(await this.view(this.pool, userId, r.group_id));
    return { groups };
  }

  async get(userId: string, groupId: string) {
    await this.member(this.pool, userId, groupId, ['ACTIVE', 'INVITED']);
    return this.view(this.pool, userId, groupId);
  }

  // ---- Members -------------------------------------------------------------------------------

  /** A responsible invites a person by their AURELIUS number, before the cycle starts. */
  async invite(
    userId: string,
    groupId: string,
    input: { accountNumber: string; role: 'RESPONSIBLE' | 'MEMBER' },
    correlationId: string | null,
  ) {
    const number = input.accountNumber.replace(/\s+/g, '').toUpperCase();
    if (!isValidAccountNumber(number)) {
      throw new ApiError('VALIDATION_FAILED', 'Invalid account number', {
        fields: ['account_number'],
      });
    }
    return inTransaction(this.pool, async (db) => {
      const group = await this.lockGroup(db, groupId);
      const me = await this.member(db, userId, groupId, ['ACTIVE']);
      requireResponsible(me);
      if (group.status !== 'FORMING') {
        throw new ApiError('CONFLICT', 'Members join before the cycle starts', {
          reason: 'CYCLE_STARTED',
        });
      }
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('group-invite:' || $1, 0))", [
        userId,
      ]);
      const recent = await db.query<{ n: string }>(
        `SELECT count(*) AS n FROM app.group_memberships
          WHERE invited_by = $1 AND user_id <> $1 AND invited_at > now() - interval '1 hour'`,
        [userId],
      );
      if (Number(recent.rows[0]!.n) >= GROUPS_POLICY.invitationsPerHour) {
        throw new ApiError('RATE_LIMITED', 'Too many invitations; try again later');
      }
      const members = await this.members(db, groupId);
      const live = members.filter((m) => m.status !== 'DECLINED');
      if (live.length >= GROUPS_POLICY.maxMembers) {
        throw new ApiError('CONFLICT', 'This group is full', {
          reason: 'GROUP_FULL',
          max_members: GROUPS_POLICY.maxMembers,
        });
      }
      if (
        input.role === 'RESPONSIBLE' &&
        live.filter((m) => m.role === 'RESPONSIBLE').length >= GROUPS_POLICY.maxResponsibles
      ) {
        throw new ApiError('CONFLICT', 'A group has at most two responsibles', {
          reason: 'TOO_MANY_RESPONSIBLES',
        });
      }
      // Same answer for unknown, closed, organization or other-currency accounts (no probing).
      const target = (
        await db.query<{ user_id: string }>(
          `SELECT pa.user_id FROM app.payment_accounts pa
             JOIN app.users u ON u.id = pa.user_id AND u.status = 'ACTIVE'
            WHERE pa.account_number = $1 AND pa.status = 'ACTIVE' AND pa.currency = $2`,
          [number, group.currency],
        )
      ).rows[0];
      if (!target) {
        throw new ApiError('BENEFICIARY_UNAVAILABLE', 'This person cannot be invited');
      }
      const existing = members.find((m) => m.user_id === target.user_id);
      if (existing && existing.status !== 'DECLINED') {
        throw new ApiError('CONFLICT', 'This person is already in the group', {
          reason: 'ALREADY_MEMBER',
        });
      }
      let membershipId: string;
      if (existing) {
        membershipId = existing.id;
        await db.query(
          `UPDATE app.group_memberships SET status = 'INVITED', role = $2, invited_by = $3,
                  invited_at = now() WHERE id = $1`,
          [existing.id, input.role, userId],
        );
      } else {
        const ins = await db.query<{ id: string }>(
          `INSERT INTO app.group_memberships (group_id, user_id, role, status, invited_by)
           VALUES ($1, $2, $3, 'INVITED', $4) RETURNING id`,
          [groupId, target.user_id, input.role, userId],
        );
        membershipId = ins.rows[0]!.id;
      }
      await enqueueOutbox(db, {
        topic: 'group.invited',
        aggregateType: 'group_membership',
        aggregateId: membershipId,
        dedupeKey: `${membershipId}:${Date.now()}`,
        payload: { group_id: groupId, user_id: target.user_id },
      });
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'GROUP_MEMBER_INVITED',
          objectType: 'group',
          objectId: groupId,
          correlationId,
        },
        db,
      );
      return this.view(db, userId, groupId);
    });
  }

  /** The invited person joins with one of their own accounts (they pay and receive on it). */
  async join(
    userId: string,
    groupId: string,
    paymentAccountId: string,
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      const group = await this.lockGroup(db, groupId);
      const me = await this.member(db, userId, groupId, ['INVITED']);
      if (group.status !== 'FORMING') {
        throw new ApiError('CONFLICT', 'The cycle has started', { reason: 'CYCLE_STARTED' });
      }
      await this.ownActiveAccount(db, userId, paymentAccountId, group.currency);
      await db.query(
        `UPDATE app.group_memberships SET status = 'ACTIVE', payment_account_id = $2, joined_at = now()
          WHERE id = $1`,
        [me.id, paymentAccountId],
      );
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'GROUP_JOINED',
          objectType: 'group',
          objectId: groupId,
          correlationId,
        },
        db,
      );
      return this.view(db, userId, groupId);
    });
  }

  async decline(userId: string, groupId: string, correlationId: string | null) {
    return inTransaction(this.pool, async (db) => {
      await this.lockGroup(db, groupId);
      const me = await this.member(db, userId, groupId, ['INVITED']);
      await db.query("UPDATE app.group_memberships SET status = 'DECLINED' WHERE id = $1", [me.id]);
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'GROUP_DECLINED',
          objectType: 'group',
          objectId: groupId,
          correlationId,
        },
        db,
      );
      return { group_id: groupId, status: 'DECLINED' };
    });
  }

  // ---- Rules ---------------------------------------------------------------------------------

  /**
   * A responsible proposes the next rule version (spec ch. 10 "toute modification sensible est
   * versionnée"). It applies only once every active member has accepted it; the proposer's own
   * proposal counts as their acceptance. During a cycle only the amount and the exit terms may
   * change, for the rounds not yet open; the order of the rounds changes by a proposal.
   */
  async proposeRules(
    userId: string,
    groupId: string,
    input: RulesInput,
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      const group = await this.lockGroup(db, groupId);
      const me = await this.member(db, userId, groupId, ['ACTIVE']);
      requireResponsible(me);
      if (group.status === 'COMPLETED') {
        throw new ApiError('CONFLICT', 'This group has completed its cycle', {
          reason: 'GROUP_COMPLETED',
        });
      }
      const members = await this.members(db, groupId);
      const active = members.filter((m) => m.status === 'ACTIVE');
      const current = await this.rules(db, groupId, 'ACTIVE');
      if (group.status === 'FORMING') {
        if (members.some((m) => m.status === 'INVITED')) {
          throw new ApiError('CONFLICT', 'Every invited person must join or decline first', {
            reason: 'INVITATIONS_PENDING',
          });
        }
        checkPayoutOrder(input.payoutOrder, active);
        const today = await this.today(db, groupId);
        const latest = addDays(today, GROUPS_POLICY.maxStartDays);
        if (input.startDate < today || input.startDate > latest) {
          throw new ApiError(
            'VALIDATION_FAILED',
            'The start date must be from today, within a year',
            {
              fields: ['start_date'],
            },
          );
        }
      } else {
        const fixed =
          input.frequency !== current!.frequency ||
          input.startDate !== current!.start_date ||
          input.payoutOrder.join() !== current!.payout_order.join();
        if (fixed) {
          throw new ApiError(
            'VALIDATION_FAILED',
            'During a cycle only the amount and the exit terms change; the order changes by a proposal',
            {
              fields: ['frequency', 'start_date', 'payout_order'],
              reason: 'RULE_FIXED_DURING_CYCLE',
            },
          );
        }
      }
      const last = await db.query<{ n: number | null }>(
        'SELECT max(version_no) AS n FROM app.group_rule_versions WHERE group_id = $1',
        [groupId],
      );
      const versionNo = (last.rows[0]!.n ?? 0) + 1;
      const hash = rulesHash(group, versionNo, input);
      await db.query(
        `UPDATE app.group_rule_versions SET status = 'SUPERSEDED'
          WHERE group_id = $1 AND status = 'PROPOSED'`,
        [groupId],
      );
      const ins = await db.query<{ id: string }>(
        `INSERT INTO app.group_rule_versions (group_id, version_no, contribution_minor, frequency,
           start_date, exit_terms, payout_order, rules_hash, status, proposed_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PROPOSED', $9) RETURNING id`,
        [
          groupId,
          versionNo,
          input.contributionMinor.toString(),
          input.frequency,
          input.startDate,
          input.exitTerms,
          input.payoutOrder,
          hash,
          userId,
        ],
      );
      await db.query(
        `INSERT INTO app.group_consents (rule_version_id, membership_id, rules_hash) VALUES ($1, $2, $3)`,
        [ins.rows[0]!.id, me.id, hash],
      );
      for (const m of active) {
        if (m.id === me.id) continue;
        await enqueueOutbox(db, {
          topic: 'group.rules_proposed',
          aggregateType: 'group_rule_version',
          aggregateId: ins.rows[0]!.id,
          dedupeKey: `${ins.rows[0]!.id}:${m.id}`,
          payload: { group_id: groupId, user_id: m.user_id },
        });
      }
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'GROUP_RULES_PROPOSED',
          objectType: 'group',
          objectId: groupId,
          correlationId,
        },
        db,
      );
      await this.activateIfAccepted(db, groupId);
      return this.view(db, userId, groupId);
    });
  }

  /** A member accepts exactly the pending rules they were shown (number and hash). */
  async consent(
    userId: string,
    groupId: string,
    input: { versionNo: number; rulesHash: string },
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      await this.lockGroup(db, groupId);
      const me = await this.member(db, userId, groupId, ['ACTIVE']);
      const pending = await this.rules(db, groupId, 'PROPOSED');
      if (!pending || pending.version_no !== input.versionNo) {
        throw new ApiError('QUOTE_CHANGED', 'These rules are no longer the pending ones', {
          reason: 'RULES_CHANGED',
        });
      }
      if (pending.rules_hash !== input.rulesHash) {
        throw new ApiError('QUOTE_CHANGED', 'The rules changed; read them again', {
          reason: 'RULES_CHANGED',
        });
      }
      await db.query('SAVEPOINT consent');
      try {
        await db.query(
          `INSERT INTO app.group_consents (rule_version_id, membership_id, rules_hash)
           VALUES ($1, $2, $3)`,
          [pending.id, me.id, input.rulesHash],
        );
      } catch (err) {
        await db.query('ROLLBACK TO SAVEPOINT consent');
        if (!isUniqueViolation(err)) throw err;
      }
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'GROUP_RULES_ACCEPTED',
          objectType: 'group',
          objectId: groupId,
          correlationId,
        },
        db,
      );
      await this.activateIfAccepted(db, groupId);
      return this.view(db, userId, groupId);
    });
  }

  /**
   * The pending version becomes the active one once every active member accepted it. The first
   * one starts the cycle: one round per member, in the agreed order, and one contribution per
   * other member and round. Later ones change the amount of the rounds not yet open.
   */
  private async activateIfAccepted(db: Queryable, groupId: string): Promise<void> {
    const pending = await this.rules(db, groupId, 'PROPOSED');
    if (!pending) return;
    const members = (await this.members(db, groupId)).filter((m) => m.status === 'ACTIVE');
    const consents = await db.query<{ membership_id: string }>(
      'SELECT membership_id FROM app.group_consents WHERE rule_version_id = $1',
      [pending.id],
    );
    const accepted = new Set(consents.rows.map((c) => c.membership_id));
    if (!members.every((m) => accepted.has(m.id))) return;
    const ids = new Set(members.map((m) => m.id));
    if (
      pending.payout_order.length !== ids.size ||
      !pending.payout_order.every((id) => ids.has(id))
    ) {
      return;
    }

    const group = (await db.query<GroupRow>('SELECT * FROM app.groups WHERE id = $1', [groupId]))
      .rows[0]!;
    await db.query(
      `UPDATE app.group_rule_versions SET status = 'SUPERSEDED' WHERE group_id = $1 AND status = 'ACTIVE'`,
      [groupId],
    );
    await db.query(
      `UPDATE app.group_rule_versions SET status = 'ACTIVE', activated_at = now() WHERE id = $1`,
      [pending.id],
    );
    if (group.status === 'FORMING') {
      const today = await this.today(db, groupId);
      let previousDue: string | null = null;
      for (let k = 0; k < pending.payout_order.length; k++) {
        const due = dueDate(pending.start_date, pending.frequency, k);
        const opens: string =
          previousDue === null ? (today < due ? today : due) : addDays(previousDue, 1);
        const s = await db.query<{ id: string }>(
          `INSERT INTO app.contribution_schedules (group_id, round_no, rule_version_id,
             beneficiary_membership_id, amount_minor, opens_on, due_on, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'OPEN') RETURNING id`,
          [
            groupId,
            k + 1,
            pending.id,
            pending.payout_order[k],
            pending.contribution_minor,
            opens,
            due,
          ],
        );
        for (const m of members) {
          if (m.id === pending.payout_order[k]) continue;
          await db.query(
            `INSERT INTO app.contributions (schedule_id, group_id, membership_id, amount_minor, status)
             VALUES ($1, $2, $3, $4, 'DUE')`,
            [s.rows[0]!.id, groupId, m.id, pending.contribution_minor],
          );
        }
        previousDue = due;
      }
      await db.query(
        `UPDATE app.groups SET status = 'ACTIVE', started_at = now(), updated_at = now() WHERE id = $1`,
        [groupId],
      );
    } else {
      const future = await db.query<{ id: string }>(
        `UPDATE app.contribution_schedules SET amount_minor = $2, rule_version_id = $3, updated_at = now()
          WHERE group_id = $1 AND status = 'OPEN' AND opens_on > app.group_today($1)
          RETURNING id`,
        [groupId, pending.contribution_minor, pending.id],
      );
      if (future.rows.length) {
        await db.query(
          `UPDATE app.contributions SET amount_minor = $2, updated_at = now()
            WHERE schedule_id = ANY ($1) AND status <> 'PAID'`,
          [future.rows.map((r) => r.id), pending.contribution_minor],
        );
      }
    }
  }

  // ---- Rounds and contributions --------------------------------------------------------------

  /**
   * GET /groups/{id}/schedules: every round, its beneficiary and who has paid (spec ch. 10
   * "transparence"). Never a balance, never another operation of a member.
   */
  async schedules(userId: string, groupId: string) {
    const me = await this.member(this.pool, userId, groupId, ['ACTIVE']);
    const members = new Map((await this.members(this.pool, groupId)).map((m) => [m.id, m]));
    const rounds = await this.pool.query<ScheduleRow & { open: boolean }>(
      `SELECT *, opens_on::text AS opens_on, due_on::text AS due_on, opens_on <= app.group_today($1) AS open
         FROM app.contribution_schedules WHERE group_id = $1 ORDER BY round_no`,
      [groupId],
    );
    const contributions = await this.pool.query<ContributionRow>(
      'SELECT * FROM app.contributions WHERE group_id = $1 ORDER BY created_at, id',
      [groupId],
    );
    const group = (
      await this.pool.query<GroupRow>('SELECT * FROM app.groups WHERE id = $1', [groupId])
    ).rows[0]!;
    return {
      group_id: groupId,
      currency: group.currency,
      rounds: rounds.rows.map((r) => {
        const own = contributions.rows.filter((c) => c.schedule_id === r.id);
        const paid = own.filter((c) => c.status === 'PAID');
        const ben = members.get(r.beneficiary_membership_id)!;
        return {
          schedule_id: r.id,
          round_no: r.round_no,
          opens_on: r.opens_on,
          due_on: r.due_on,
          status: r.status,
          open: r.open,
          amount_minor: r.amount_minor,
          beneficiary: {
            membership_id: ben.id,
            display_name: displayName(ben.given_name, ben.family_name),
            is_me: ben.id === me.id,
          },
          collected_minor: paid.reduce((a, c) => a + BigInt(c.amount_minor), 0n).toString(),
          expected_minor: own.reduce((a, c) => a + BigInt(c.amount_minor), 0n).toString(),
          contributions: own.map((c) => {
            const m = members.get(c.membership_id)!;
            const mine = m.id === me.id;
            return {
              // Only the member's own contribution carries its id: the one they can pay.
              contribution_id: mine ? c.id : null,
              member: { display_name: displayName(m.given_name, m.family_name), is_me: mine },
              amount_minor: c.amount_minor,
              status: c.status,
              paid_at: c.paid_at?.toISOString() ?? null,
              can_pay: mine && c.status !== 'PAID' && r.open,
            };
          }),
        };
      }),
    };
  }

  /**
   * POST /contribution-quotes: the member's own contribution only (TC-D09: nobody else can ask
   * for it), to the round's current beneficiary, for the group's amount, priced by the server.
   * The member then confirms the order with their PIN and passkey, like any payment.
   */
  async quoteContribution(userId: string, contributionId: string, payerAccountId?: string) {
    return inTransaction(this.pool, async (db) => {
      const { rows } = await db.query<
        ContributionRow & {
          user_id: string;
          member_account_id: string;
          beneficiary_account_id: string;
          beneficiary_given: string;
          beneficiary_family: string;
          beneficiary_number: string;
          beneficiary_status: string;
          currency: string;
          group_status: string;
          group_name: string;
          round_no: number;
          due_on: string;
          open: boolean;
        }
      >(
        `SELECT c.*, m.user_id, m.payment_account_id AS member_account_id,
                b.payment_account_id AS beneficiary_account_id,
                bp.given_name AS beneficiary_given, bp.family_name AS beneficiary_family,
                bpa.account_number AS beneficiary_number, bpa.status AS beneficiary_status,
                g.currency, g.status AS group_status, g.name AS group_name,
                s.round_no, s.due_on::text AS due_on, s.opens_on <= app.group_today(c.group_id) AS open
           FROM app.contributions c
           JOIN app.group_memberships m ON m.id = c.membership_id
           JOIN app.contribution_schedules s ON s.id = c.schedule_id
           JOIN app.groups g ON g.id = c.group_id
           JOIN app.group_memberships b ON b.id = s.beneficiary_membership_id
           JOIN app.person_profiles bp ON bp.user_id = b.user_id
           JOIN app.payment_accounts bpa ON bpa.id = b.payment_account_id
          WHERE c.id = $1`,
        [contributionId],
      );
      const c = rows[0];
      // Someone else's contribution looks like none at all (TC-D09).
      if (!c || c.user_id !== userId) throw new ApiError('NOT_FOUND', 'Not found');
      if (payerAccountId && payerAccountId !== c.member_account_id) {
        throw new ApiError('VALIDATION_FAILED', 'Pay from the account you joined the group with', {
          fields: ['payer_account_id'],
        });
      }
      if (c.status === 'PAID') {
        throw new ApiError('CONFLICT', 'This contribution is already paid', {
          reason: 'ALREADY_PAID',
        });
      }
      if (!c.open || c.group_status !== 'ACTIVE') {
        throw new ApiError('CONFLICT', 'This round is not open yet', { reason: 'NOT_OPEN_YET' });
      }
      if (c.beneficiary_status !== 'ACTIVE') {
        throw new ApiError('BENEFICIARY_UNAVAILABLE', 'This account cannot receive payments');
      }
      const quote = await this.payments.quoteContribution(db, userId, c.member_account_id, {
        payeeAccountId: c.beneficiary_account_id,
        displayName: displayName(c.beneficiary_given, c.beneficiary_family),
        maskedNumber: maskAccountNumber(c.beneficiary_number),
        contributionId: c.id,
        amountMinor: BigInt(c.amount_minor),
        currency: c.currency,
      });
      return {
        ...quote,
        contribution: {
          contribution_id: c.id,
          group_id: c.group_id,
          group_name: c.group_name,
          round_no: c.round_no,
          due_on: c.due_on,
          status: c.status,
        },
      };
    });
  }

  // ---- Changing the beneficiary of a round (TC-D10) -----------------------------------------

  async propose(
    userId: string,
    input: { groupId: string; roundA: number; roundB: number; reason: string },
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      const group = await this.lockGroup(db, input.groupId);
      const me = await this.member(db, userId, input.groupId, ['ACTIVE']);
      requireResponsible(me);
      if (group.status !== 'ACTIVE') {
        throw new ApiError('CONFLICT', 'The cycle has not started or is over', {
          reason: 'GROUP_NOT_ACTIVE',
        });
      }
      if (input.roundA === input.roundB) {
        throw new ApiError('VALIDATION_FAILED', 'Choose two different rounds', {
          fields: ['round_a', 'round_b'],
        });
      }
      const [a, b] = await this.swappable(db, input.groupId, input.roundA, input.roundB);
      const members = (await this.members(db, input.groupId)).filter((m) => m.status === 'ACTIVE');
      const responsibles = members.filter((m) => m.role === 'RESPONSIBLE');
      const required = new Set([a.beneficiary_membership_id, b.beneficiary_membership_id]);
      const other = responsibles.find((m) => m.id !== me.id);
      if (other) required.add(other.id);
      else for (const m of members) required.add(m.id);
      const ins = await db.query<{ id: string }>(
        `INSERT INTO app.distribution_proposals (group_id, schedule_a_id, schedule_b_id, reason,
           proposed_by, required_approvers, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'PENDING') RETURNING id`,
        [input.groupId, a.id, b.id, input.reason, me.id, [...required]],
      );
      const id = ins.rows[0]!.id;
      if (required.has(me.id)) {
        await db.query(
          `INSERT INTO app.distribution_approvals (proposal_id, membership_id, decision)
           VALUES ($1, $2, 'APPROVE')`,
          [id, me.id],
        );
      }
      for (const m of members) {
        if (!required.has(m.id) || m.id === me.id) continue;
        await enqueueOutbox(db, {
          topic: 'group.distribution_proposed',
          aggregateType: 'distribution_proposal',
          aggregateId: id,
          dedupeKey: `${id}:${m.id}`,
          payload: { group_id: input.groupId, user_id: m.user_id },
        });
      }
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'GROUP_DISTRIBUTION_PROPOSED',
          objectType: 'distribution_proposal',
          objectId: id,
          correlationId,
        },
        db,
      );
      await this.applyIfApproved(db, id);
      return this.proposalView(db, userId, id);
    });
  }

  async decide(
    userId: string,
    proposalId: string,
    decision: 'APPROVE' | 'REJECT',
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      const p0 = (
        await db.query<ProposalRow>(
          'SELECT *, required_approvers::text[] AS required_approvers FROM app.distribution_proposals WHERE id = $1',
          [proposalId],
        )
      ).rows[0];
      if (!p0) throw new ApiError('NOT_FOUND', 'Not found');
      await this.lockGroup(db, p0.group_id);
      const me = await this.member(db, userId, p0.group_id, ['ACTIVE']);
      const p = (
        await db.query<ProposalRow>(
          'SELECT *, required_approvers::text[] AS required_approvers FROM app.distribution_proposals WHERE id = $1',
          [proposalId],
        )
      ).rows[0]!;
      if (!p.required_approvers.includes(me.id)) {
        throw new ApiError('PERMISSION_DENIED', 'Your approval is not required for this proposal');
      }
      if (p.status !== 'PENDING') {
        throw new ApiError('CONFLICT', 'This proposal is already decided', { status: p.status });
      }
      await db.query('SAVEPOINT decide');
      try {
        await db.query(
          `INSERT INTO app.distribution_approvals (proposal_id, membership_id, decision)
           VALUES ($1, $2, $3)`,
          [p.id, me.id, decision],
        );
      } catch (err) {
        await db.query('ROLLBACK TO SAVEPOINT decide');
        if (!isUniqueViolation(err)) throw err;
        throw new ApiError('CONFLICT', 'You already answered this proposal', {
          reason: 'ALREADY_ANSWERED',
        });
      }
      if (decision === 'REJECT') {
        await db.query(
          `UPDATE app.distribution_proposals SET status = 'REJECTED', decided_at = now() WHERE id = $1`,
          [p.id],
        );
      }
      await this.audit.record(
        {
          actorUserId: userId,
          action:
            decision === 'APPROVE' ? 'GROUP_DISTRIBUTION_APPROVED' : 'GROUP_DISTRIBUTION_REJECTED',
          objectType: 'distribution_proposal',
          objectId: p.id,
          correlationId,
        },
        db,
      );
      if (decision === 'APPROVE') await this.applyIfApproved(db, p.id);
      return this.proposalView(db, userId, p.id);
    });
  }

  async proposals(userId: string, groupId: string) {
    await this.member(this.pool, userId, groupId, ['ACTIVE']);
    const { rows } = await this.pool.query<{ id: string }>(
      'SELECT id FROM app.distribution_proposals WHERE group_id = $1 ORDER BY created_at DESC, id',
      [groupId],
    );
    const proposals = [];
    for (const r of rows) proposals.push(await this.proposalView(this.pool, userId, r.id));
    return { proposals };
  }

  /** Every required member approved: swap the two beneficiaries, if both rounds are still unpaid. */
  private async applyIfApproved(db: Queryable, proposalId: string): Promise<void> {
    const p = (
      await db.query<ProposalRow>(
        'SELECT *, required_approvers::text[] AS required_approvers FROM app.distribution_proposals WHERE id = $1',
        [proposalId],
      )
    ).rows[0]!;
    const approvals = await db.query<{ membership_id: string }>(
      `SELECT membership_id FROM app.distribution_approvals
        WHERE proposal_id = $1 AND decision = 'APPROVE'`,
      [p.id],
    );
    const yes = new Set(approvals.rows.map((a) => a.membership_id));
    if (!p.required_approvers.every((m) => yes.has(m))) return;
    const rounds = await db.query<ScheduleRow>(
      'SELECT * FROM app.contribution_schedules WHERE id IN ($1, $2) ORDER BY round_no FOR UPDATE',
      [p.schedule_a_id, p.schedule_b_id],
    );
    const a = rounds.rows.find((r) => r.id === p.schedule_a_id)!;
    const b = rounds.rows.find((r) => r.id === p.schedule_b_id)!;
    await this.swappable(db, p.group_id, a.round_no, b.round_no);
    const x = a.beneficiary_membership_id;
    const y = b.beneficiary_membership_id;
    // In round A, y now receives and x pays in y's place; the reverse in round B.
    await db.query(
      `UPDATE app.contribution_schedules SET beneficiary_membership_id = $2, updated_at = now() WHERE id = $1`,
      [a.id, y],
    );
    await db.query(
      `UPDATE app.contributions SET membership_id = $3, updated_at = now()
        WHERE schedule_id = $1 AND membership_id = $2`,
      [a.id, y, x],
    );
    await db.query(
      `UPDATE app.contribution_schedules SET beneficiary_membership_id = $2, updated_at = now() WHERE id = $1`,
      [b.id, x],
    );
    await db.query(
      `UPDATE app.contributions SET membership_id = $3, updated_at = now()
        WHERE schedule_id = $1 AND membership_id = $2`,
      [b.id, x, y],
    );
    await db.query(
      `UPDATE app.distribution_proposals SET status = 'APPLIED', decided_at = now() WHERE id = $1`,
      [p.id],
    );
  }

  /** Two rounds of the group whose beneficiaries may still change: nobody has paid into them. */
  private async swappable(
    db: Queryable,
    groupId: string,
    roundA: number,
    roundB: number,
  ): Promise<[ScheduleRow, ScheduleRow]> {
    const { rows } = await db.query<ScheduleRow & { paid: number }>(
      `SELECT s.*, (SELECT count(*)::int FROM app.contributions c
                     WHERE c.schedule_id = s.id AND c.status = 'PAID') AS paid
         FROM app.contribution_schedules s WHERE s.group_id = $1 AND s.round_no IN ($2, $3)`,
      [groupId, roundA, roundB],
    );
    const a = rows.find((r) => r.round_no === roundA);
    const b = rows.find((r) => r.round_no === roundB);
    if (!a || !b) {
      throw new ApiError('VALIDATION_FAILED', 'No such round in this group', {
        fields: ['round_a', 'round_b'],
      });
    }
    if (a.paid > 0 || b.paid > 0 || a.status !== 'OPEN' || b.status !== 'OPEN') {
      throw new ApiError('CONFLICT', 'A round already paid into keeps its beneficiary', {
        reason: 'ROUND_ALREADY_PAID',
      });
    }
    return [a, b];
  }

  // ---- Views and helpers ---------------------------------------------------------------------

  private async view(db: Queryable, userId: string, groupId: string) {
    const group = (await db.query<GroupRow>('SELECT * FROM app.groups WHERE id = $1', [groupId]))
      .rows[0]!;
    const members = await this.members(db, groupId);
    const me = members.find((m) => m.user_id === userId)!;
    const active = await this.rules(db, groupId, 'ACTIVE');
    const pending = await this.rules(db, groupId, 'PROPOSED');
    const consents = pending
      ? new Set(
          (
            await db.query<{ membership_id: string }>(
              'SELECT membership_id FROM app.group_consents WHERE rule_version_id = $1',
              [pending.id],
            )
          ).rows.map((r) => r.membership_id),
        )
      : new Set<string>();
    const name = (m: MemberRow) => displayName(m.given_name, m.family_name);
    const rules = (r: RuleRow) => ({
      version_no: r.version_no,
      status: r.status,
      contribution_minor: r.contribution_minor,
      frequency: r.frequency,
      start_date: r.start_date,
      exit_terms: r.exit_terms,
      payout_order: r.payout_order.map((id) => {
        const m = members.find((x) => x.id === id);
        return { membership_id: id, display_name: m ? name(m) : null };
      }),
      rules_hash: r.rules_hash,
      activated_at: r.activated_at?.toISOString() ?? null,
    });
    return {
      group_id: group.id,
      name: group.name,
      kind: group.kind,
      currency: group.currency,
      // DEC-12: no collective wallet; each contribution goes to the round's beneficiary.
      holding_mode: group.holding_mode,
      status: group.status,
      started_at: group.started_at?.toISOString() ?? null,
      completed_at: group.completed_at?.toISOString() ?? null,
      created_at: group.created_at.toISOString(),
      my_membership: {
        membership_id: me.id,
        role: me.role,
        status: me.status,
        is_responsible: me.role === 'RESPONSIBLE',
      },
      // Invited people see the group, its responsibles and its rules, not the other members.
      members:
        me.status === 'ACTIVE'
          ? members
              .filter((m) => m.status !== 'DECLINED')
              .map((m) => ({
                membership_id: m.id,
                display_name: name(m),
                role: m.role,
                status: m.status,
                is_me: m.id === me.id,
                accepted_pending_rules: pending ? consents.has(m.id) : null,
              }))
          : members
              .filter((m) => m.role === 'RESPONSIBLE' && m.status === 'ACTIVE')
              .map((m) => ({
                membership_id: m.id,
                display_name: name(m),
                role: m.role,
                status: m.status,
                is_me: false,
                accepted_pending_rules: null,
              })),
      active_rules: active ? rules(active) : null,
      pending_rules: pending
        ? {
            ...rules(pending),
            accepted_by_me: consents.has(me.id),
            accepted_count: consents.size,
            member_count: members.filter((m) => m.status === 'ACTIVE').length,
          }
        : null,
    };
  }

  private async proposalView(db: Queryable, userId: string, id: string) {
    const p = (
      await db.query<ProposalRow & { round_a: number; round_b: number }>(
        `SELECT p.*, p.required_approvers::text[] AS required_approvers, a.round_no AS round_a, b.round_no AS round_b
           FROM app.distribution_proposals p
           JOIN app.contribution_schedules a ON a.id = p.schedule_a_id
           JOIN app.contribution_schedules b ON b.id = p.schedule_b_id
          WHERE p.id = $1`,
        [id],
      )
    ).rows[0]!;
    const members = new Map((await this.members(db, p.group_id)).map((m) => [m.id, m]));
    const me = [...members.values()].find((m) => m.user_id === userId)!;
    const answers = await db.query<{ membership_id: string; decision: string }>(
      'SELECT membership_id, decision FROM app.distribution_approvals WHERE proposal_id = $1',
      [p.id],
    );
    const by = new Map(answers.rows.map((a) => [a.membership_id, a.decision]));
    return {
      distribution_proposal_id: p.id,
      group_id: p.group_id,
      round_a: p.round_a,
      round_b: p.round_b,
      reason: p.reason,
      status: p.status,
      proposed_by_me: p.proposed_by === me.id,
      approvals: p.required_approvers.map((mid) => {
        const m = members.get(mid)!;
        return {
          display_name: displayName(m.given_name, m.family_name),
          is_me: mid === me.id,
          decision: by.get(mid) ?? null,
        };
      }),
      can_answer: p.status === 'PENDING' && p.required_approvers.includes(me.id) && !by.has(me.id),
      decided_at: p.decided_at?.toISOString() ?? null,
      created_at: p.created_at.toISOString(),
    };
  }

  private async lockGroup(db: Queryable, groupId: string): Promise<GroupRow> {
    const g = (
      await db.query<GroupRow>('SELECT * FROM app.groups WHERE id = $1 FOR UPDATE', [groupId])
    ).rows[0];
    if (!g) throw new ApiError('NOT_FOUND', 'Not found');
    return g;
  }

  /** The caller's membership; a group they are not in looks like no group (404). */
  private async member(
    db: Queryable,
    userId: string,
    groupId: string,
    statuses: MemberRow['status'][],
  ): Promise<MemberRow> {
    const m = (await this.members(db, groupId)).find((x) => x.user_id === userId);
    if (!m || !statuses.includes(m.status)) throw new ApiError('NOT_FOUND', 'Not found');
    return m;
  }

  private async members(db: Queryable, groupId: string): Promise<MemberRow[]> {
    const { rows } = await db.query<MemberRow>(
      `SELECT m.*, p.given_name, p.family_name FROM app.group_memberships m
         JOIN app.person_profiles p ON p.user_id = m.user_id
        WHERE m.group_id = $1 ORDER BY m.invited_at, m.id`,
      [groupId],
    );
    return rows;
  }

  private async rules(
    db: Queryable,
    groupId: string,
    status: 'ACTIVE' | 'PROPOSED',
  ): Promise<RuleRow | undefined> {
    return (
      await db.query<RuleRow>(
        `SELECT *, start_date::text AS start_date, payout_order::text[] AS payout_order
           FROM app.group_rule_versions
          WHERE group_id = $1 AND status = $2`,
        [groupId, status],
      )
    ).rows[0];
  }

  private async today(db: Queryable, groupId: string): Promise<string> {
    return (await db.query<{ d: string }>('SELECT app.group_today($1)::text AS d', [groupId]))
      .rows[0]!.d;
  }

  private async ownActiveAccount(
    db: Queryable,
    userId: string,
    accountId: string,
    currency: string,
  ): Promise<void> {
    const { rows } = await db.query<{ status: string; currency: string }>(
      'SELECT status, currency FROM app.payment_accounts WHERE id = $1 AND user_id = $2',
      [accountId, userId],
    );
    const a = rows[0];
    if (!a) throw new ApiError('NOT_FOUND', 'Not found');
    if (a.status !== 'ACTIVE') {
      throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot take part in a group');
    }
    if (a.currency !== currency) {
      throw new ApiError('VALIDATION_FAILED', 'Currency does not match the account', {
        fields: ['currency'],
      });
    }
  }
}

function requireResponsible(m: MemberRow): void {
  if (m.role !== 'RESPONSIBLE') {
    throw new ApiError('PERMISSION_DENIED', 'Only a responsible of the group can do this');
  }
}

function checkPayoutOrder(order: string[], active: MemberRow[]): void {
  const ids = new Set(active.map((m) => m.id));
  if (
    active.length < 2 ||
    order.length !== ids.size ||
    new Set(order).size !== order.length ||
    !order.every((id) => ids.has(id))
  ) {
    throw new ApiError('VALIDATION_FAILED', 'The order must name every member exactly once', {
      fields: ['payout_order'],
      member_count: active.length,
    });
  }
}

/** What each member accepts: the group, the version and every rule (spec ch. 10). */
function rulesHash(group: GroupRow, versionNo: number, r: RulesInput): string {
  return sha256Hex(
    stableStringify({
      v: 1,
      group_id: group.id,
      currency: group.currency,
      holding_mode: group.holding_mode,
      version_no: versionNo,
      contribution_minor: r.contributionMinor,
      frequency: r.frequency,
      start_date: r.startDate,
      exit_terms: r.exitTerms,
      payout_order: r.payoutOrder,
    }),
  );
}

/** Calendar arithmetic on YYYY-MM-DD dates, in UTC so no time zone shifts a day. */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Due date of round k (0-based): weekly, or the same day each month (clamped to its last day). */
export function dueDate(start: string, frequency: Frequency, k: number): string {
  if (frequency === 'WEEKLY') return addDays(start, 7 * k);
  const [y, m, day] = start.split('-').map(Number) as [number, number, number];
  const month = m - 1 + k;
  const year = y + Math.floor(month / 12);
  const mon = ((month % 12) + 12) % 12;
  const last = new Date(Date.UTC(year, mon + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, mon, Math.min(day, last))).toISOString().slice(0, 10);
}
