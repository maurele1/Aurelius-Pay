import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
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
import { authenticationResponse, pin, uuid } from '../common/schemas.js';
import { parseBody, UuidParam } from '../common/validation.js';
import { AgentsService } from './agents.service.js';
import { DepositsService } from './deposits.service.js';
import { LiquidityService } from './liquidity.service.js';
import { TillsService } from './tills.service.js';

const MAX_MINOR = 9_223_372_036_854_775_807n;
const amountMinor = z
  .string()
  .regex(/^[1-9]\d{0,18}$/)
  .transform((v) => BigInt(v))
  .refine((v) => v <= MAX_MINOR);
const countMinor = z
  .string()
  .regex(/^(0|[1-9]\d{0,18})$/)
  .transform((v) => BigInt(v))
  .refine((v) => v <= MAX_MINOR);
const accountNumber = z
  .string()
  .transform((v) => v.replace(/\s+/g, '').toUpperCase())
  .pipe(z.string().regex(/^AP[A-Z]{2}\d{16}$/));

const pointsSchema = z.strictObject({
  city: z.string().trim().min(2).max(80).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const openTillSchema = z.strictObject({ agent_point_id: uuid, opening_count_minor: countMinor });
const countSchema = z.strictObject({
  kind: z.enum(['INTERIM', 'CLOSING']),
  counted_minor: countMinor,
});
const reviewSchema = z.strictObject({ note: z.string().trim().min(3).max(200) });
const liquiditySchema = z.strictObject({
  organization_id: uuid,
  agent_point_id: uuid.optional(),
  kind: z.literal('ELECTRONIC'),
  amount_minor: amountMinor,
});
const settlementSchema = z.strictObject({
  settlement_reference: z.string().regex(/^[A-Za-z0-9_-]{3,64}$/),
  transfer_reference: z.string().regex(/^LQ-[0-9A-Z]{10}$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  amount_minor: z.string().regex(/^[1-9]\d{0,18}$/),
});
const depositQuoteSchema = z.strictObject({
  till_id: uuid,
  account_number: accountNumber,
  amount_minor: amountMinor,
});
const pinSchema = z.strictObject({ pin });
const operationSchema = z.strictObject({
  kind: z.literal('DEPOSIT'),
  cash_deposit_quote_id: uuid,
  quote_hash: z.string().regex(/^[0-9a-f]{64}$/),
  challenge_id: uuid,
  pin_verification_token: z.string().min(1).max(128),
  device_assertion: authenticationResponse,
  /** The operator confirms it counted the cash it received (spec ch. 11, step 4). */
  cash_counted: z.literal(true),
});

/**
 * Agents and cash (spec ch. 18 "Agents" and "Liquidité"; ADR-0008). Cash routes open from the agent
 * app only (AGENT sessions); the owner manages the agent from the Business portal.
 */
@Controller()
export class AgentsController {
  constructor(
    private readonly agents: AgentsService,
    private readonly tills: TillsService,
    private readonly liquidity: LiquidityService,
    private readonly deposits: DepositsService,
    private readonly idempotency: IdempotencyService,
  ) {}

  /** The owner asks for the (SIMULATED) agent licence and opens the electronic float. */
  @Post('organizations/:id/agent-profile')
  @Access('recent-business-session')
  @HttpCode(201)
  activate(
    @Param('id', UuidParam) orgId: string,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    return this.agents.activate(requireSession(principal).userId, orgId, correlationId);
  }

  @Get('organizations/:id/agent-profile')
  @Access('business-session', 'agent-session')
  profile(@Param('id', UuidParam) orgId: string, @CurrentPrincipal() principal: Principal) {
    return this.agents.get(requireSession(principal).userId, orgId);
  }

  @Get('agent-points')
  @Access('session', 'agent-session', 'business-session')
  points(@Query() query: unknown) {
    const input = parseBody(pointsSchema, query);
    return this.agents.listPoints({ city: input.city, limit: input.limit });
  }

  @Get('agent-points/:id')
  @Access('session', 'agent-session', 'business-session')
  point(@Param('id', UuidParam) id: string) {
    return this.agents.getPoint(id);
  }

  // ------------------------------------------------------------------------------------------
  // Tills
  // ------------------------------------------------------------------------------------------

  @Post('agent-tills')
  @Access('agent-session')
  @HttpCode(201)
  openTill(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(openTillSchema, body);
    return this.tills.open(
      requireSession(principal).userId,
      { pointId: input.agent_point_id, openingCountMinor: input.opening_count_minor },
      correlationId,
    );
  }

  @Get('agent-tills/:id')
  @Access('agent-session', 'business-session')
  till(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    return this.tills.get(requireSession(principal).userId, id);
  }

  @Post('agent-tills/:id/counts')
  @Access('agent-session')
  @HttpCode(201)
  count(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(countSchema, body);
    return this.tills.count(
      requireSession(principal).userId,
      id,
      { kind: input.kind, countedMinor: input.counted_minor },
      correlationId,
    );
  }

  @Post('agent-till-counts/:id/reviews')
  @Access('agent-session', 'business-session')
  @HttpCode(201)
  review(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(reviewSchema, body);
    return this.tills.review(requireSession(principal).userId, id, input.note, correlationId);
  }

  // ------------------------------------------------------------------------------------------
  // Liquidity
  // ------------------------------------------------------------------------------------------

  @Post('liquidity-requests')
  @Access('agent-session', 'business-session')
  async requestLiquidity(
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const input = parseBody(liquiditySchema, body);
    const out = await this.idempotency.run(
      { userId: session.userId, route: 'POST /liquidity-requests', key, fingerprint: body },
      async () => ({
        status: 201,
        body: await this.liquidity.create(
          session.userId,
          {
            orgId: input.organization_id,
            pointId: input.agent_point_id,
            amountMinor: input.amount_minor,
          },
          correlationId,
        ),
      }),
    );
    res.status(out.status);
    return out.body;
  }

  @Post('liquidity-requests/:id/approvals')
  @Access('agent-session', 'business-session')
  @HttpCode(201)
  approveLiquidity(
    @Param('id', UuidParam) id: string,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    return this.liquidity.approve(requireSession(principal).userId, id, correlationId);
  }

  @Get('liquidity-requests/:id')
  @Access('agent-session', 'business-session')
  getLiquidity(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    return this.liquidity.get(requireSession(principal).userId, id);
  }

  /** SIMULATION: the simulated bank's signed settlement notice (refused in production). */
  @Post('simulated-bank/settlements')
  @Access('public')
  @HttpCode(200)
  settle(
    @Body() body: unknown,
    @Headers('x-simulated-bank-signature') signature: string | undefined,
    @CorrelationId() correlationId: string | null,
  ) {
    return this.liquidity.settle(parseBody(settlementSchema, body), signature, correlationId);
  }

  // ------------------------------------------------------------------------------------------
  // Deposits
  // ------------------------------------------------------------------------------------------

  @Post('cash-deposit-quotes')
  @Access('agent-session')
  async depositQuote(
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const input = parseBody(depositQuoteSchema, body);
    const out = await this.idempotency.run(
      { userId: session.userId, route: 'POST /cash-deposit-quotes', key, fingerprint: body },
      async () => ({
        status: 201,
        body: await this.deposits.createQuote(session.userId, {
          tillId: input.till_id,
          accountNumber: input.account_number,
          amountMinor: input.amount_minor,
        }),
      }),
    );
    res.status(out.status);
    return out.body;
  }

  /** The operator's own PIN, for this deposit only; returns the passkey challenge to sign. */
  @Post('cash-deposit-quotes/:id/pin-verifications')
  @Access('agent-session')
  @HttpCode(201)
  verifyPin(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(pinSchema, body);
    return this.deposits.verifyPin(requireSession(principal), id, input.pin, correlationId);
  }

  @Post('cash-operations')
  @Access('agent-session')
  async operate(
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const input = parseBody(operationSchema, body);
    const out = await this.idempotency.run(
      { userId: session.userId, route: 'POST /cash-operations', key, fingerprint: body },
      async () => ({
        status: 201,
        body: await this.deposits.deposit(
          session,
          {
            quoteId: input.cash_deposit_quote_id,
            quoteHash: input.quote_hash,
            challengeId: input.challenge_id,
            pinVerificationToken: input.pin_verification_token,
            deviceAssertion: input.device_assertion as never,
          },
          correlationId,
        ),
      }),
    );
    res.status(out.status);
    return out.body;
  }

  @Get('cash-operations/:id')
  @Access('agent-session', 'session')
  operation(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    return this.deposits.get(requireSession(principal), id);
  }
}
