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
import { ApiError } from '../common/api-error.js';
import { IdempotencyService } from '../common/idempotency.service.js';
import { uuid } from '../common/schemas.js';
import { parseBody, UuidParam } from '../common/validation.js';
import { FUNDING_METHODS } from './funding.connector.js';
import { FundingMethodsService } from './funding-methods.service.js';
import { TOPUP_METHODS, TopupsService } from './topups.service.js';

const MAX_MINOR = 9_223_372_036_854_775_807n;
const amountMinor = z
  .string()
  .regex(/^[1-9]\d{0,18}$/)
  .transform((v) => BigInt(v))
  .refine((v) => v <= MAX_MINOR);

// Mobile money needs the paying wallet's number; a card has none (the payer enters the card on
// the acquirer's page, never in the app).
const quoteSchema = z
  .strictObject({
    payment_account_id: uuid,
    method: z.enum(TOPUP_METHODS),
    amount_minor: amountMinor,
    payer_phone: z
      .string()
      .regex(/^\+[1-9][0-9]{7,14}$/)
      .optional(),
  })
  .superRefine((v, ctx) => {
    if ((v.method === 'CARD') !== (v.payer_phone === undefined)) {
      ctx.addIssue({ code: 'custom', path: ['payer_phone'], message: 'payer_phone' });
    }
  });
const chargebackSchema = z.strictObject({
  chargeback_id: z.string().min(1).max(128),
  method: z.literal('CARD'),
  reference: z.string().min(1).max(64),
  provider_reference: z.string().min(1).max(128),
  currency: z.string().regex(/^[A-Z]{3}$/),
  amount_minor: z.string().regex(/^[1-9]\d{0,18}$/),
  reason_code: z.string().regex(/^[A-Z0-9_.-]{1,32}$/),
});
const noticeSchema = z.strictObject({
  notice_id: z.string().min(1).max(128),
  method: z.enum(FUNDING_METHODS),
  reference: z.string().min(1).max(64),
  provider_reference: z.string().min(1).max(128),
  status: z.enum(['SUCCEEDED', 'FAILED']),
  currency: z.string().regex(/^[A-Z]{3}$/),
  amount_minor: z.string().regex(/^[1-9]\d{0,18}$/),
});

/**
 * Top-up by MTN MoMo, Orange Money (spec ch. 12, ADR-0029) or card (ADR-0030). The account is
 * credited only on the provider's verified notice, never when the app comes back.
 */
@Controller()
export class TopupsController {
  constructor(
    private readonly topups: TopupsService,
    private readonly methods: FundingMethodsService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post('wallet-topups')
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
      { userId: session.userId, route: 'POST /wallet-topups', key, fingerprint: body },
      async () => ({
        status: 201,
        body: await this.topups.quote(session.userId, {
          accountId: input.payment_account_id,
          method: input.method,
          amountMinor: input.amount_minor,
          payerPhone: input.payer_phone ?? null,
        }),
      }),
    );
    res.status(out.status);
    return out.body;
  }

  @Post('wallet-topups/:id/start')
  @Access('session')
  async start(
    @Param('id', UuidParam) id: string,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const out = await this.idempotency.run(
      {
        userId: session.userId,
        route: `POST /wallet-topups/${id}/start`,
        key,
        fingerprint: { id },
      },
      async () => ({
        status: 200,
        body: await this.topups.start(session.userId, id, correlationId),
      }),
    );
    res.status(out.status);
    return out.body;
  }

  @Get('wallet-topups')
  @Access('session')
  list(@CurrentPrincipal() principal: Principal) {
    return this.topups.list(requireSession(principal).userId);
  }

  @Get('wallet-topups/:id')
  @Access('session')
  get(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    return this.topups.get(requireSession(principal).userId, id);
  }

  /** SIMULATION: the simulated providers' signed notices (refused in production). */
  @Post('simulated-funding/notices')
  @Access('public')
  @HttpCode(200)
  async notice(
    @Body() body: unknown,
    @Headers('x-simulated-funding-signature') signature: string | undefined,
    @CorrelationId() correlationId: string | null,
  ) {
    const notice = parseBody(noticeSchema, body);
    const connector = this.methods.connectorNamed('SIMULATED');
    if (!connector || !connector.verifyNotice(notice, signature)) {
      throw new ApiError('AUTHENTICATION_REQUIRED', 'Invalid notice signature');
    }
    return this.topups.applyNotice(notice, connector.name, correlationId);
  }

  /** SIMULATION: the simulated card acquirer's signed chargebacks (refused in production). */
  @Post('simulated-funding/chargebacks')
  @Access('public')
  @HttpCode(200)
  async chargeback(
    @Body() body: unknown,
    @Headers('x-simulated-funding-signature') signature: string | undefined,
    @CorrelationId() correlationId: string | null,
  ) {
    const chargeback = parseBody(chargebackSchema, body);
    const connector = this.methods.connectorNamed('SIMULATED');
    if (!connector || !connector.verifyChargeback(chargeback, signature)) {
      throw new ApiError('AUTHENTICATION_REQUIRED', 'Invalid chargeback signature');
    }
    return this.topups.applyChargeback(chargeback, connector.name, correlationId);
  }
}
