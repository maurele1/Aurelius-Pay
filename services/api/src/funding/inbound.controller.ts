import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import {
  Access,
  CorrelationId,
  CurrentPrincipal,
  type Principal,
  requireSession,
} from '../access/access.decorators.js';
import { ApiError } from '../common/api-error.js';
import { parseBody, UuidParam } from '../common/validation.js';
import type { PartnerRequest } from './funding.connector.js';
import { FundingMethodsService } from './funding-methods.service.js';
import { INBOUND_PURPOSES, InboundTransfersService } from './inbound.service.js';

const accountNumber = z.string().regex(/^AP[A-Z]{2}[0-9]{16}$/);
const amount = z.string().regex(/^[1-9]\d{0,18}$/);
const checkSchema = z.strictObject({ account_number: accountNumber });
const quoteSchema = z.strictObject({
  partner_transfer_id: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/),
  account_number: accountNumber,
  receive_currency: z.string().regex(/^[A-Z]{3}$/),
  receive_amount_minor: amount,
  source_currency: z.string().regex(/^[A-Z]{3}$/),
  source_amount_minor: amount,
  partner_fee_minor: z.string().regex(/^(0|[1-9]\d{0,18})$/),
  fx_rate: z.string().regex(/^[0-9]{1,9}(\.[0-9]{1,9})?$/),
  sender_name: z.string().trim().min(1).max(140),
  sender_country: z.string().regex(/^[A-Z]{2}$/),
  purpose: z.enum(INBOUND_PURPOSES),
});
const confirmSchema = z.strictObject({
  partner_transfer_id: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/),
  fx_proof_reference: z.string().trim().min(1).max(128),
});

/**
 * SIMULATION: the corridor partner's API (ADR-0031), refused in production. Each request is
 * signed in X-Simulated-Funding-Signature over its route and body. A real partner gets its own
 * connector, credentials and channel once DEC-11 is decided.
 */
@Controller()
export class InboundTransfersController {
  constructor(
    private readonly inbound: InboundTransfersService,
    private readonly methods: FundingMethodsService,
  ) {}

  @Post('simulated-corridor/beneficiary-checks')
  @Access('public')
  @HttpCode(200)
  check(
    @Body() body: unknown,
    @Headers('x-simulated-funding-signature') signature: string | undefined,
  ) {
    const input = parseBody(checkSchema, body);
    const connector = this.partner(
      { route: 'POST /simulated-corridor/beneficiary-checks', ...input },
      signature,
    );
    return this.inbound.checkBeneficiary(input.account_number, connector);
  }

  @Post('simulated-corridor/inbound-quotes')
  @Access('public')
  @HttpCode(200)
  quote(
    @Body() body: unknown,
    @Headers('x-simulated-funding-signature') signature: string | undefined,
  ) {
    const input = parseBody(quoteSchema, body);
    const connector = this.partner(
      { route: 'POST /simulated-corridor/inbound-quotes', ...input },
      signature,
    );
    return this.inbound.quote(input, connector);
  }

  @Post('simulated-corridor/inbound-quotes/:id/confirm')
  @Access('public')
  @HttpCode(200)
  confirm(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @Headers('x-simulated-funding-signature') signature: string | undefined,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(confirmSchema, body);
    const connector = this.partner(
      { route: `POST /simulated-corridor/inbound-quotes/${id}/confirm`, ...input },
      signature,
    );
    return this.inbound.confirm(id, input, connector, correlationId);
  }

  /** The customer's received transfers. */
  @Get('inbound-transfers')
  @Access('session')
  list(@CurrentPrincipal() principal: Principal) {
    return this.inbound.listForUser(requireSession(principal).userId);
  }

  /** One received transfer: the beneficiary's receipt, both currencies. */
  @Get('inbound-transfers/:id')
  @Access('session')
  get(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    return this.inbound.getForUser(requireSession(principal).userId, id);
  }

  private partner(request: PartnerRequest, signature: string | undefined): string {
    const connector = this.methods.connectorNamed('SIMULATED');
    if (!connector || !connector.verifyPartnerRequest(request, signature)) {
      throw new ApiError('AUTHENTICATION_REQUIRED', 'Invalid partner signature');
    }
    return connector.name;
  }
}

/** The monthly report of inbound transfers for finance and compliance (BEAC, ADR-0031). */
@Controller('ops/inbound-transfers')
export class InboundTransfersOpsController {
  constructor(private readonly inbound: InboundTransfersService) {}

  @Get('report')
  @Access('operations-session')
  report(@Query('month') month: string | undefined, @CurrentPrincipal() principal: Principal) {
    if (!month || !/^20[0-9]{2}-(0[1-9]|1[0-2])$/.test(month)) {
      throw new ApiError('VALIDATION_FAILED', 'Invalid request', { fields: ['month'] });
    }
    return this.inbound.monthlyReport(requireSession(principal).userId, month);
  }
}
