import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import {
  Access,
  CorrelationId,
  CurrentPrincipal,
  type Principal,
  requireSession,
} from '../access/access.decorators.js';
import { uuid } from '../common/schemas.js';
import { parseBody, UuidParam } from '../common/validation.js';
import { FUNDING_METHODS } from '../funding/funding.connector.js';
import { CIRCUITS } from './circuits.service.js';
import { OPERATION_TYPES } from './finance.service.js';
import { OperationsService } from './operations.service.js';
import { STAFF_ROLES } from './staff.js';

const role = z.enum(STAFF_ROLES);
const reason = z.string().trim().min(5).max(500);
const requestSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('STAFF_ENROLLMENT'),
    reason,
    display_name: z.string().trim().min(2).max(80),
    roles: z.array(role).min(1).max(STAFF_ROLES.length),
    language: z.enum(['fr', 'en']).default('fr'),
    customer_account_number: z.string().trim().min(10).max(40).optional(),
  }),
  z.strictObject({ kind: z.literal('ROLE_GRANT'), reason, staff_user_id: uuid, role }),
  z.strictObject({ kind: z.literal('ROLE_REVOKE'), reason, staff_user_id: uuid, role }),
  z.strictObject({ kind: z.literal('STAFF_SUSPEND'), reason, staff_user_id: uuid }),
  z.strictObject({ kind: z.literal('RECOVERY_APPROVAL'), reason, recovery_case_id: uuid }),
  z.strictObject({
    kind: z.literal('DISPUTE_CREDIT'),
    reason,
    dispute_id: uuid,
    amount_minor: z.string().regex(/^[1-9][0-9]{0,15}$/),
  }),
  z.strictObject({ kind: z.literal('CIRCUIT_REOPEN'), reason, circuit: z.enum(CIRCUITS) }),
  z.strictObject({
    kind: z.literal('COUNTRY_CHANGE'),
    reason,
    country: z.strictObject({
      code: z.string().regex(/^[A-Z]{2}$/),
      currency: z.string().regex(/^[A-Z]{3}$/),
      time_zone: z
        .string()
        .regex(/^[A-Za-z]+(\/[A-Za-z0-9_+-]+)+$/)
        .max(64),
      opening_enabled: z.boolean(),
      partner_bank: z.string().regex(/^[A-Z][A-Z0-9_]{2,39}$/),
      partner_bank_name: z.string().trim().min(2).max(120).nullable(),
      link_domain: z
        .string()
        .regex(/^(?=.{4,253}$)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/)
        .nullable(),
      hosting_provider: z.string().trim().min(2).max(80).nullable(),
      hosting_region: z.string().trim().min(2).max(80).nullable(),
    }),
  }),
  z.strictObject({
    kind: z.literal('FUNDING_METHOD_CHANGE'),
    reason,
    funding_method: z.strictObject({
      country: z.string().regex(/^[A-Z]{2}$/),
      method: z.enum(FUNDING_METHODS),
      connector: z.string().regex(/^[A-Z][A-Z0-9_]{2,39}$/),
      provider_name: z.string().trim().min(2).max(120).nullable(),
      enabled: z.boolean(),
    }),
  }),
]);
const minor = z.string().regex(/^(0|[1-9][0-9]{0,15})$/);
const positive = z.string().regex(/^[1-9][0-9]{0,15}$/);
const code = z.string().regex(/^[A-Z0-9_]{3,64}$/);
const rounding = z.enum(['DOWN', 'UP', 'HALF_UP']);
const operationType = z.enum(OPERATION_TYPES);
const effective = z.string().datetime({ offset: true });
const feeRule = z.strictObject({
  rule_code: code,
  operation_type: operationType,
  country: z.string().regex(/^[A-Z]{2}$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  min_amount_minor: positive,
  max_amount_minor: positive.nullable(),
  fixed_minor: minor,
  rate_bp: z.number().int().min(0).max(10_000),
  floor_minor: minor,
  cap_minor: minor.nullable(),
  rounding,
  effective_from: effective,
  justification: z.string().trim().min(5).max(500),
});
const taxRule = z.strictObject({
  tax_code: code,
  jurisdiction: z.string().regex(/^[A-Z]{2}$/),
  operation_type: operationType,
  currency: z.string().regex(/^[A-Z]{3}$/),
  legal_basis: z.string().trim().min(5).max(500),
  collector: z.string().regex(/^[A-Z0-9_]{2,64}$/),
  base: z.enum(['PRINCIPAL', 'FEE']),
  fixed_minor: minor,
  rate_bp: z.number().int().min(0).max(10_000),
  threshold_minor: minor,
  cap_minor: minor.nullable(),
  rounding,
  effective_from: effective,
});
const ruleEnd = { reason, action: z.literal('END'), rule_id: uuid, ends_at: effective };
const financeRequestSchema = z.union([
  z.strictObject({
    kind: z.literal('FEE_RULE_CHANGE'),
    reason,
    action: z.literal('NEW_VERSION'),
    rule: feeRule,
  }),
  z.strictObject({
    kind: z.literal('TAX_RULE_CHANGE'),
    reason,
    action: z.literal('NEW_VERSION'),
    rule: taxRule,
  }),
  z.strictObject({ kind: z.enum(['FEE_RULE_CHANGE', 'TAX_RULE_CHANGE']), ...ruleEnd }),
  z.strictObject({
    kind: z.literal('ADJUSTMENT'),
    reason,
    reconciliation_item_id: uuid,
    account_number: z.string().trim().min(10).max(40),
    direction: z.enum(['CREDIT', 'DEBIT']),
    counterpart: z.enum(['SUSPENSE', 'LOSSES_AND_RETURNS']),
    amount_minor: positive,
  }),
  z.strictObject({ kind: z.literal('RECONCILIATION_CLOSE'), reason, reconciliation_item_id: uuid }),
]);
const anyRequestSchema = z.union([requestSchema, financeRequestSchema]);
const decisionSchema = z.strictObject({
  decision: z.enum(['APPROVE', 'REJECT']),
  note: z.string().trim().min(1).max(500).optional(),
});
const statusSchema = z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED']).optional();

/** The operations portal (apps/operations-web): staff sessions only (ADR-0013). */
@Controller('ops')
export class OperationsController {
  constructor(private readonly ops: OperationsService) {}

  @Get('me')
  @Access('operations-session')
  me(@CurrentPrincipal() principal: Principal) {
    return this.ops.me(requireSession(principal).userId);
  }

  @Get('staff')
  @Access('operations-session')
  staff(@CurrentPrincipal() principal: Principal) {
    return this.ops.listStaff(requireSession(principal).userId);
  }

  @Get('requests')
  @Access('operations-session')
  requests(@Query('status') status: unknown, @CurrentPrincipal() principal: Principal) {
    return this.ops.listRequests(
      requireSession(principal).userId,
      parseBody(statusSchema, status ?? undefined),
    );
  }

  @Get('requests/:id')
  @Access('operations-session')
  request(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    return this.ops.getRequest(requireSession(principal).userId, id);
  }

  /** Prepares a two-person request; a fresh passkey check is needed. */
  @Post('requests')
  @Access('recent-operations-session')
  @HttpCode(201)
  create(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    return this.ops.createRequest(
      requireSession(principal).userId,
      parseBody(anyRequestSchema, body),
      correlationId,
    );
  }

  /** Another staff member approves or rejects; a fresh passkey check is needed. */
  @Post('requests/:id/decisions')
  @Access('recent-operations-session')
  @HttpCode(201)
  decide(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(decisionSchema, body);
    return this.ops.decide(
      requireSession(principal).userId,
      id,
      input.decision,
      input.note,
      correlationId,
    );
  }

  @Post('requests/:id/cancel')
  @Access('operations-session')
  @HttpCode(200)
  cancel(
    @Param('id', UuidParam) id: string,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    return this.ops.cancel(requireSession(principal).userId, id, correlationId);
  }
}
