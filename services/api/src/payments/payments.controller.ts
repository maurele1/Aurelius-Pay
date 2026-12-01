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
import { parseBody } from '../common/validation.js';
import { AuthorizationService } from './authorization.service.js';
import { BeneficiariesService } from './beneficiaries.service.js';
import { PaymentsService } from './payments.service.js';

const MAX_MINOR = 9_223_372_036_854_775_807n;
/** Amounts travel as strings of digits in minor units (spec ch. 18); never as JSON numbers. */
const amountMinor = z
  .string()
  .regex(/^[1-9]\d{0,18}$/)
  .transform((v) => BigInt(v))
  .refine((v) => v <= MAX_MINOR);

const lookupSchema = z.union([
  z.strictObject({ account_number: z.string().min(1).max(40) }),
  // A merchant location's static QR (spec ch. 8): names the payee, never authorizes a debit.
  z.strictObject({ merchant_location_id: uuid }),
  // A payment request addressed to the caller (ADR-0019): names the payee and the amount.
  z.strictObject({ payment_request_id: uuid }),
  // A proximity session where the caller pays (ADR-0020): names the partner who receives.
  z.strictObject({ proximity_session_id: uuid }),
]);
const quoteSchema = z.strictObject({
  payer_account_id: uuid,
  beneficiary_lookup_id: uuid,
  amount_minor: amountMinor,
  currency: z.string().regex(/^[A-Z]{3}$/),
});
const orderSchema = z.strictObject({ quote_id: uuid });
const verifySchema = z.strictObject({ order_id: uuid, pin });
const authorizationSchema = z.strictObject({
  quote_hash: z.string().regex(/^[0-9a-f]{64}$/),
  challenge_id: uuid,
  pin_verification_token: z.string().min(1).max(128),
  device_assertion: authenticationResponse,
});
const listSchema = z.strictObject({
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

@Controller()
export class PaymentsController {
  constructor(
    private readonly beneficiaries: BeneficiariesService,
    private readonly payments: PaymentsService,
    private readonly authorizations: AuthorizationService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post('beneficiary-lookups')
  @Access('session')
  @HttpCode(201)
  lookup(@Body() body: unknown, @CurrentPrincipal() principal: Principal) {
    const input = parseBody(lookupSchema, body);
    const session = requireSession(principal);
    const userId = session.userId;
    if ('proximity_session_id' in input) {
      return this.beneficiaries.lookupProximity(
        { userId, credentialId: session.credentialId },
        input.proximity_session_id,
      );
    }
    if ('payment_request_id' in input) {
      return this.beneficiaries.lookupRequest(userId, input.payment_request_id);
    }
    return 'merchant_location_id' in input
      ? this.beneficiaries.lookupLocation(userId, input.merchant_location_id)
      : this.beneficiaries.lookup(userId, input.account_number);
  }

  @Post('payment-quotes')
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
      { userId: session.userId, route: 'POST /payment-quotes', key, fingerprint: body },
      async () => ({
        status: 201,
        body: await this.payments.createQuote(session.userId, {
          payerAccountId: input.payer_account_id,
          beneficiaryLookupId: input.beneficiary_lookup_id,
          amountMinor: input.amount_minor,
          currency: input.currency,
        }),
      }),
    );
    res.status(out.status);
    return out.body;
  }

  @Post('payment-orders')
  @Access('session')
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
      { userId: session.userId, route: 'POST /payment-orders', key, fingerprint: body },
      async () => ({
        status: 201,
        body: await this.payments.createOrder(session.userId, input.quote_id, correlationId),
      }),
    );
    res.status(out.status);
    return out.body;
  }

  @Get('payment-orders')
  @Access('session')
  list(@Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    const input = parseBody(listSchema, query);
    return this.payments.list(requireSession(principal).userId, input.cursor, input.limit);
  }

  @Get('payment-orders/:id')
  @Access('session')
  get(@Param('id') id: string, @CurrentPrincipal() principal: Principal) {
    return this.payments.get(requireSession(principal).userId, parseBody(uuid, id));
  }

  @Get('payment-orders/:id/receipt')
  @Access('session')
  receipt(@Param('id') id: string, @CurrentPrincipal() principal: Principal) {
    return this.payments.receipt(requireSession(principal).userId, parseBody(uuid, id));
  }

  @Post('payment-orders/:id/authorizations')
  @Access('session')
  async authorize(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const orderId = parseBody(uuid, id);
    const input = parseBody(authorizationSchema, body);
    const out = await this.idempotency.run(
      {
        userId: session.userId,
        route: 'POST /payment-orders/{id}/authorizations',
        key,
        fingerprint: { order_id: orderId, body },
      },
      async () => {
        const r = await this.authorizations.authorize(
          session,
          orderId,
          {
            quoteHash: input.quote_hash,
            challengeId: input.challenge_id,
            pinVerificationToken: input.pin_verification_token,
            deviceAssertion: input.device_assertion as never,
          },
          correlationId,
        );
        return { status: r.status, body: r.order };
      },
    );
    res.status(out.status);
    return out.body;
  }

  @Post('payment-orders/:id/cancel')
  @Access('session')
  async cancel(
    @Param('id') id: string,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const orderId = parseBody(uuid, id);
    const out = await this.idempotency.run(
      {
        userId: session.userId,
        route: 'POST /payment-orders/{id}/cancel',
        key,
        fingerprint: { order_id: orderId },
      },
      async () => ({
        status: 200,
        body: await this.payments.cancel(session.userId, orderId, correlationId),
      }),
    );
    res.status(out.status);
    return out.body;
  }

  /**
   * Spec ch. 18: receives the PIN once, for one order, and returns a single-use token bound to that
   * order plus the passkey challenge to sign. The PIN is never stored, logged or echoed.
   */
  @Post('security/pin/verify-transaction')
  @Access('session')
  @HttpCode(201)
  verifyTransaction(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(verifySchema, body);
    return this.authorizations.verifyTransactionPin(
      requireSession(principal),
      input.order_id,
      input.pin,
      correlationId,
    );
  }
}
