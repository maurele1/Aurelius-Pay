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
]);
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
      parseBody(requestSchema, body),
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
