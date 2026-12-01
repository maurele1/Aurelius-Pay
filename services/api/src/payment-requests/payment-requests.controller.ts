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
import { uuid } from '../common/schemas.js';
import { parseBody } from '../common/validation.js';
import { REQUESTS_POLICY } from './payment-requests.policy.js';
import { PaymentRequestsService } from './payment-requests.service.js';

const MAX_MINOR = 9_223_372_036_854_775_807n;
const amountMinor = z
  .string()
  .regex(/^[1-9]\d{0,18}$/)
  .transform((v) => BigInt(v))
  .refine((v) => v <= MAX_MINOR);

const createSchema = z.strictObject({
  payer_account_number: z.string().min(1).max(40),
  // Optional: a business account where the caller sells; by default their own account.
  payee_account_id: uuid.optional(),
  amount_minor: amountMinor,
  currency: z.string().regex(/^[A-Z]{3}$/),
  reason: z.string().trim().min(1).max(80).optional(),
  expires_in_seconds: z
    .number()
    .int()
    .min(REQUESTS_POLICY.minTtlSeconds)
    .max(REQUESTS_POLICY.maxTtlSeconds)
    .optional(),
});
const listSchema = z.strictObject({
  box: z.enum(['incoming', 'outgoing']).default('incoming'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const declineSchema = z.strictObject({
  block: z.boolean().default(false),
  report: z.boolean().default(false),
});

/** Payment requests between AP accounts (ADR-0019). None of these routes moves money. */
@Controller('payment-requests')
export class PaymentRequestsController {
  constructor(
    private readonly requests: PaymentRequestsService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post()
  @Access('session')
  async create(
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const userId = requireSession(principal).userId;
    const input = parseBody(createSchema, body);
    const out = await this.idempotency.run(
      { userId, route: 'POST /payment-requests', key, fingerprint: body },
      async () => ({
        status: 201,
        body: await this.requests.create(
          userId,
          {
            payerAccountNumber: input.payer_account_number,
            payeeAccountId: input.payee_account_id,
            amountMinor: input.amount_minor,
            currency: input.currency,
            reason: input.reason,
            ttlSeconds: input.expires_in_seconds,
          },
          correlationId,
        ),
      }),
    );
    res.status(out.status);
    return out.body;
  }

  @Get()
  @Access('session')
  list(@Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    const input = parseBody(listSchema, query);
    return this.requests.list(requireSession(principal).userId, input.box, input.limit);
  }

  @Get(':id')
  @Access('session')
  get(@Param('id') id: string, @CurrentPrincipal() principal: Principal) {
    return this.requests.get(requireSession(principal).userId, parseBody(uuid, id));
  }

  @Post(':id/decline')
  @Access('session')
  @HttpCode(200)
  decline(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(declineSchema, body ?? {});
    return this.requests.decline(
      requireSession(principal).userId,
      parseBody(uuid, id),
      input,
      correlationId,
    );
  }

  @Post(':id/cancel')
  @Access('session')
  @HttpCode(200)
  cancel(
    @Param('id') id: string,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    return this.requests.cancel(
      requireSession(principal).userId,
      parseBody(uuid, id),
      correlationId,
    );
  }
}
