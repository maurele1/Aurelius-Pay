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
import { ApiError } from '../common/api-error.js';
import { IdempotencyService } from '../common/idempotency.service.js';
import { authenticationResponse, pin, uuid } from '../common/schemas.js';
import { parseBody, UuidParam } from '../common/validation.js';
import { FundingService, isFundingReference } from '../payroll/funding.service.js';
import { AgentsService } from './agents.service.js';
import { DepositsService } from './deposits.service.js';
import { DisputesService } from './disputes.service.js';
import { DISPUTE_CATEGORIES } from './disputes.policy.js';
import { LiquidityService } from './liquidity.service.js';
import { TillsService } from './tills.service.js';
import { WithdrawalsService } from './withdrawals.service.js';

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
const tillsQuerySchema = z.strictObject({ status: z.enum(['OPEN', 'CLOSED']).optional() });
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
  transfer_reference: z.string().regex(/^(LQ|FD)-[0-9A-Z]{10}$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  amount_minor: z.string().regex(/^[1-9]\d{0,18}$/),
});
const depositQuoteSchema = z.strictObject({
  till_id: uuid,
  account_number: accountNumber,
  amount_minor: amountMinor,
});
const pinSchema = z.strictObject({ pin });
const proofFields = {
  quote_hash: z.string().regex(/^[0-9a-f]{64}$/),
  challenge_id: uuid,
  pin_verification_token: z.string().min(1).max(128),
  device_assertion: authenticationResponse,
};
const depositSchema = z.strictObject({
  kind: z.literal('DEPOSIT'),
  cash_deposit_quote_id: uuid,
  ...proofFields,
  /** The operator confirms it counted the cash it received (spec ch. 11, step 4). */
  cash_counted: z.literal(true),
});
const withdrawalSchema = z.strictObject({
  kind: z.literal('WITHDRAWAL'),
  cash_withdrawal_quote_id: uuid,
  ...proofFields,
});
const operationSchema = z.discriminatedUnion('kind', [depositSchema, withdrawalSchema]);
const withdrawalQuoteSchema = z.strictObject({
  account_id: uuid,
  agent_point_id: uuid,
  amount_minor: amountMinor,
});
const acceptSchema = z.strictObject({
  till_id: uuid,
  withdrawal_code: z
    .string()
    .transform((v) => v.replace(/[\s-]+/g, ''))
    .pipe(z.string().regex(/^\d{8}$/)),
});
const deliveryConfirmSchema = z.strictObject({ cash_handed_over: z.literal(true) });
const disputeSchema = z.strictObject({
  category: z.enum(DISPUTE_CATEGORIES),
  cash_operation_id: uuid.optional(),
  payment_order_id: uuid.optional(),
  agent_point_id: uuid.optional(),
  occurred_at: z.iso
    .datetime({ offset: true })
    .transform((v) => new Date(v))
    .optional(),
  amount_minor: amountMinor.optional(),
  receipt_reference: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9-]{3,40}$/)
    .optional(),
  description: z.string().trim().min(3).max(1000),
});
const evidenceSchema = z.strictObject({
  kind: z.enum(['NOTE', 'REFERENCE']),
  content: z.string().trim().min(1).max(1000),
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
    private readonly withdrawals: WithdrawalsService,
    private readonly disputes: DisputesService,
    private readonly idempotency: IdempotencyService,
    private readonly funding: FundingService,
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

  /** The operator's own tills; `status=OPEN` gives the till it works at now (0 or 1). */
  @Get('agent-tills')
  @Access('agent-session')
  myTills(@Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    const input = parseBody(tillsQuerySchema, query);
    return this.tills.listMine(requireSession(principal).userId, input.status);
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
    const notice = parseBody(settlementSchema, body);
    // Employer funding (FD-…, ADR-0011) or agent liquidity (LQ-…): the reference says which.
    return isFundingReference(notice.transfer_reference)
      ? this.funding.settle(notice, signature, correlationId)
      : this.liquidity.settle(notice, signature, correlationId);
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

  // ------------------------------------------------------------------------------------------
  // Withdrawals (customer app)
  // ------------------------------------------------------------------------------------------

  @Post('cash-withdrawal-quotes')
  @Access('session')
  async withdrawalQuote(
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const input = parseBody(withdrawalQuoteSchema, body);
    const out = await this.idempotency.run(
      { userId: session.userId, route: 'POST /cash-withdrawal-quotes', key, fingerprint: body },
      async () => ({
        status: 201,
        body: await this.withdrawals.createQuote(session.userId, {
          accountId: input.account_id,
          pointId: input.agent_point_id,
          amountMinor: input.amount_minor,
        }),
      }),
    );
    res.status(out.status);
    return out.body;
  }

  /** The customer's own PIN, for this withdrawal only; returns the passkey challenge to sign. */
  @Post('cash-withdrawal-quotes/:id/pin-verifications')
  @Access('session')
  @HttpCode(201)
  verifyWithdrawalPin(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(pinSchema, body);
    return this.withdrawals.verifyPin(requireSession(principal), id, input.pin, correlationId);
  }

  /**
   * A deposit from the agent app (operator's PIN and passkey), or a withdrawal from the customer
   * app (customer's PIN and passkey). An agent can never start a withdrawal: an account number or
   * a printed QR identifies an account, it never authorizes a debit (TC-C09).
   */
  @Post('cash-operations')
  @Access('agent-session', 'session')
  async operate(
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const input = parseBody(operationSchema, body);
    if ((input.kind === 'WITHDRAWAL') !== (session.audience === 'CUSTOMER')) {
      throw new ApiError('PERMISSION_DENIED', 'This operation is confirmed from another app', {
        reason: input.kind === 'WITHDRAWAL' ? 'CUSTOMER_APP_ONLY' : 'AGENT_APP_ONLY',
      });
    }
    const proof = {
      quoteHash: input.quote_hash,
      challengeId: input.challenge_id,
      pinVerificationToken: input.pin_verification_token,
      deviceAssertion: input.device_assertion as never,
    };
    // The withdrawal code is shown once: it is never stored, so a replay does not return it.
    let code: string | undefined;
    const out = await this.idempotency.run(
      { userId: session.userId, route: 'POST /cash-operations', key, fingerprint: body },
      async () => {
        if (input.kind === 'DEPOSIT') {
          return {
            status: 201,
            body: await this.deposits.deposit(
              session,
              { quoteId: input.cash_deposit_quote_id, ...proof },
              correlationId,
            ),
          };
        }
        const reserved = await this.withdrawals.reserve(
          session,
          { quoteId: input.cash_withdrawal_quote_id, ...proof },
          correlationId,
        );
        code = reserved.code;
        return { status: 201, body: { ...reserved.view, withdrawal_code: null } };
      },
    );
    res.status(out.status);
    if (input.kind === 'WITHDRAWAL') {
      const view = out.body as { cash_operation_id: string };
      return {
        ...view,
        withdrawal_code: code ?? null,
        qr_payload: code ? `aurelius-wd:v1:${view.cash_operation_id}:${code}` : null,
      };
    }
    return out.body;
  }

  @Get('cash-operations/:id')
  @Access('agent-session', 'session')
  async operation(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    const session = requireSession(principal);
    return (await this.withdrawals.kindOf(id)) === 'WITHDRAWAL'
      ? this.withdrawals.get(session, id)
      : this.deposits.get(session, id);
  }

  /** The customer cancels a withdrawal not yet handed over; the reservation is released. */
  @Post('cash-operations/:id/cancel')
  @Access('session')
  @HttpCode(200)
  cancelWithdrawal(
    @Param('id', UuidParam) id: string,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    return this.withdrawals.cancel(requireSession(principal), id, correlationId);
  }

  @Get('agent-points/:id/withdrawals')
  @Access('agent-session')
  pendingWithdrawals(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    return this.withdrawals.pendingAtPoint(requireSession(principal).userId, id);
  }

  @Post('cash-operations/:id/accept')
  @Access('agent-session')
  @HttpCode(200)
  accept(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(acceptSchema, body);
    return this.withdrawals.accept(
      requireSession(principal).userId,
      id,
      { tillId: input.till_id, code: input.withdrawal_code },
      correlationId,
    );
  }

  @Post('cash-operations/:id/delivery-start')
  @Access('agent-session')
  @HttpCode(200)
  startDelivery(
    @Param('id', UuidParam) id: string,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    return this.withdrawals.startDelivery(requireSession(principal).userId, id, correlationId);
  }

  @Post('cash-operations/:id/delivery-confirm')
  @Access('agent-session')
  @HttpCode(200)
  confirmDelivery(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    parseBody(deliveryConfirmSchema, body);
    return this.withdrawals.confirmDelivery(requireSession(principal).userId, id, correlationId);
  }

  // ------------------------------------------------------------------------------------------
  // Disputes
  // ------------------------------------------------------------------------------------------

  @Post('disputes')
  @Access('session', 'agent-session')
  async openDispute(
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const input = parseBody(disputeSchema, body);
    const out = await this.idempotency.run(
      { userId: session.userId, route: 'POST /disputes', key, fingerprint: body },
      async () => ({
        status: 201,
        body: await this.disputes.open(
          session,
          {
            category: input.category,
            operationId: input.cash_operation_id,
            paymentOrderId: input.payment_order_id,
            pointId: input.agent_point_id,
            occurredAt: input.occurred_at,
            amountMinor: input.amount_minor,
            receiptReference: input.receipt_reference,
            description: input.description,
          },
          correlationId,
        ),
      }),
    );
    res.status(out.status);
    return out.body;
  }

  @Get('disputes/categories')
  @Access('session')
  disputeCategories() {
    return this.disputes.categories();
  }

  @Get('disputes/:id')
  @Access('session', 'agent-session')
  dispute(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    return this.disputes.get(requireSession(principal), id);
  }

  @Post('disputes/:id/evidence')
  @Access('session', 'agent-session')
  @HttpCode(201)
  addEvidence(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(evidenceSchema, body);
    return this.disputes.addEvidence(requireSession(principal), id, input, correlationId);
  }
}
