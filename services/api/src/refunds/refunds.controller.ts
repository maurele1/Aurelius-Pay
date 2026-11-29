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
import { RefundsService } from './refunds.service.js';

const MAX_MINOR = 9_223_372_036_854_775_807n;
const amountMinor = z
  .string()
  .regex(/^[1-9]\d{0,18}$/)
  .transform((v) => BigInt(v))
  .refine((v) => v <= MAX_MINOR);

const quoteSchema = z.strictObject({
  amount_minor: amountMinor,
  reason: z.string().trim().min(3).max(200),
});
const orderSchema = z.strictObject({ refund_quote_id: uuid });
const pinSchema = z.strictObject({ pin });
const authorizationSchema = z.strictObject({
  quote_hash: z.string().regex(/^[0-9a-f]{64}$/),
  challenge_id: uuid,
  pin_verification_token: z.string().min(1).max(128),
  device_assertion: authenticationResponse,
});
const listSchema = z.strictObject({
  status: z
    .enum(['AWAITING_AUTHORIZATION', 'COMPLETED', 'FAILED', 'CANCELLED', 'EXPIRED'])
    .optional(),
  original_order_id: uuid.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

/** Refunds (spec ch. 18 "Remboursements"), from the Business portal only. */
@Controller()
export class RefundsController {
  constructor(
    private readonly refunds: RefundsService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post('payment-orders/:id/refund-quotes')
  @Access('business-session')
  async quote(
    @Param('id', UuidParam) orderId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const input = parseBody(quoteSchema, body);
    const out = await this.idempotency.run(
      {
        userId: session.userId,
        route: 'POST /payment-orders/{id}/refund-quotes',
        key,
        fingerprint: { order_id: orderId, body },
      },
      async () => ({
        status: 201,
        body: await this.refunds.createQuote(session.userId, orderId, {
          amountMinor: input.amount_minor,
          reason: input.reason,
        }),
      }),
    );
    res.status(out.status);
    return out.body;
  }

  @Post('refund-orders')
  @Access('business-session')
  async order(
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const input = parseBody(orderSchema, body);
    const out = await this.idempotency.run(
      { userId: session.userId, route: 'POST /refund-orders', key, fingerprint: body },
      async () => ({
        status: 201,
        body: await this.refunds.createOrder(session.userId, input.refund_quote_id, correlationId),
      }),
    );
    res.status(out.status);
    return out.body;
  }

  @Get('refund-orders/:id')
  @Access('business-session')
  get(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    return this.refunds.get(requireSession(principal).userId, id);
  }

  @Get('organizations/:id/refund-orders')
  @Access('business-session')
  list(
    @Param('id', UuidParam) orgId: string,
    @Query() query: unknown,
    @CurrentPrincipal() principal: Principal,
  ) {
    const input = parseBody(listSchema, query);
    return this.refunds.list(requireSession(principal).userId, orgId, {
      status: input.status,
      originalOrderId: input.original_order_id,
      limit: input.limit,
    });
  }

  /** The approver's own PIN, for this refund only; returns the passkey challenge to sign. */
  @Post('refund-orders/:id/pin-verifications')
  @Access('business-session')
  @HttpCode(201)
  verifyPin(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(pinSchema, body);
    return this.refunds.verifyPin(requireSession(principal), id, input.pin, correlationId);
  }

  @Post('refund-orders/:id/authorizations')
  @Access('business-session')
  async authorize(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const input = parseBody(authorizationSchema, body);
    const out = await this.idempotency.run(
      {
        userId: session.userId,
        route: 'POST /refund-orders/{id}/authorizations',
        key,
        fingerprint: { refund_order_id: id, body },
      },
      async () => ({
        status: 201,
        body: await this.refunds.authorize(
          session,
          id,
          {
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
}
