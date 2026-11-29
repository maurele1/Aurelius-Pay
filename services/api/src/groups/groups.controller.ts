import { Body, Controller, Get, Headers, HttpCode, Param, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import {
  Access,
  CorrelationId,
  CurrentPrincipal,
  type Principal,
  requireSession,
} from '../access/access.decorators.js';
import { IdempotencyService } from '../common/idempotency.service.js';
import { uuid } from '../common/schemas.js';
import { parseBody, UuidParam } from '../common/validation.js';
import { GROUPS_POLICY } from './groups.policy.js';
import { GroupsService } from './groups.service.js';

const MAX_MINOR = 9_223_372_036_854_775_807n;
const amountMinor = z
  .string()
  .regex(/^[1-9]\d{0,18}$/)
  .transform((v) => BigInt(v))
  .refine((v) => v <= MAX_MINOR);
const date = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/);

const createSchema = z.strictObject({
  name: z.string().trim().min(2).max(80),
  currency: z.string().regex(/^[A-Z]{3}$/),
  payment_account_id: uuid,
});
const inviteSchema = z.strictObject({
  account_number: z.string().min(10).max(40),
  role: z.enum(['MEMBER', 'RESPONSIBLE']).default('MEMBER'),
});
const joinSchema = z.strictObject({ payment_account_id: uuid });
const rulesSchema = z.strictObject({
  contribution_minor: amountMinor,
  frequency: z.enum(GROUPS_POLICY.frequencies),
  start_date: date,
  exit_terms: z.string().trim().min(10).max(1000),
  payout_order: z.array(uuid).min(2).max(GROUPS_POLICY.maxMembers),
});
const consentSchema = z.strictObject({
  version_no: z.number().int().min(1),
  rules_hash: z.string().regex(/^[0-9a-f]{64}$/),
});
const quoteSchema = z.strictObject({ contribution_id: uuid, payer_account_id: uuid.optional() });
const proposalSchema = z.strictObject({
  group_id: uuid,
  round_a: z.number().int().min(1),
  round_b: z.number().int().min(1),
  reason: z.string().trim().min(3).max(200),
});
const decisionSchema = z.strictObject({ decision: z.enum(['APPROVE', 'REJECT']) });

/** Tontines and groups (spec ch. 10, 18 "Groupes", "Tontines"), from the customer app. */
@Controller()
export class GroupsController {
  constructor(
    private readonly groups: GroupsService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post('groups')
  @Access('session')
  @HttpCode(201)
  create(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(createSchema, body);
    return this.groups.create(
      requireSession(principal).userId,
      { name: input.name, currency: input.currency, paymentAccountId: input.payment_account_id },
      correlationId,
    );
  }

  @Get('groups')
  @Access('session')
  list(@CurrentPrincipal() principal: Principal) {
    return this.groups.list(requireSession(principal).userId);
  }

  @Get('groups/:id')
  @Access('session')
  get(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    return this.groups.get(requireSession(principal).userId, id);
  }

  @Post('groups/:id/invitations')
  @Access('session')
  @HttpCode(201)
  invite(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(inviteSchema, body);
    return this.groups.invite(
      requireSession(principal).userId,
      id,
      { accountNumber: input.account_number, role: input.role },
      correlationId,
    );
  }

  /** The invited person joins with one of their own accounts. */
  @Post('groups/:id/join')
  @Access('session')
  @HttpCode(200)
  join(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(joinSchema, body);
    return this.groups.join(
      requireSession(principal).userId,
      id,
      input.payment_account_id,
      correlationId,
    );
  }

  @Post('groups/:id/decline')
  @Access('session')
  @HttpCode(200)
  decline(
    @Param('id', UuidParam) id: string,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    return this.groups.decline(requireSession(principal).userId, id, correlationId);
  }

  @Post('groups/:id/rule-versions')
  @Access('session')
  @HttpCode(201)
  proposeRules(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(rulesSchema, body);
    return this.groups.proposeRules(
      requireSession(principal).userId,
      id,
      {
        contributionMinor: input.contribution_minor,
        frequency: input.frequency,
        startDate: input.start_date,
        exitTerms: input.exit_terms,
        payoutOrder: input.payout_order,
      },
      correlationId,
    );
  }

  @Post('groups/:id/consents')
  @Access('session')
  @HttpCode(201)
  consent(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(consentSchema, body);
    return this.groups.consent(
      requireSession(principal).userId,
      id,
      { versionNo: input.version_no, rulesHash: input.rules_hash },
      correlationId,
    );
  }

  @Get('groups/:id/schedules')
  @Access('session')
  schedules(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    return this.groups.schedules(requireSession(principal).userId, id);
  }

  @Get('groups/:id/distribution-proposals')
  @Access('session')
  proposals(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    return this.groups.proposals(requireSession(principal).userId, id);
  }

  /** A quote for the caller's own contribution; then POST /payment-orders, PIN and passkey. */
  @Post('contribution-quotes')
  @Access('session')
  async quote(
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const input = parseBody(quoteSchema, body);
    const out = await this.idempotency.run(
      { userId: session.userId, route: 'POST /contribution-quotes', key, fingerprint: body },
      async () => ({
        status: 201,
        body: await this.groups.quoteContribution(
          session.userId,
          input.contribution_id,
          input.payer_account_id,
        ),
      }),
    );
    res.status(out.status);
    return out.body;
  }

  @Post('distribution-proposals')
  @Access('session')
  @HttpCode(201)
  propose(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(proposalSchema, body);
    return this.groups.propose(
      requireSession(principal).userId,
      {
        groupId: input.group_id,
        roundA: input.round_a,
        roundB: input.round_b,
        reason: input.reason,
      },
      correlationId,
    );
  }

  @Post('distribution-proposals/:id/approvals')
  @Access('session')
  @HttpCode(201)
  decide(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(decisionSchema, body);
    return this.groups.decide(requireSession(principal).userId, id, input.decision, correlationId);
  }
}
