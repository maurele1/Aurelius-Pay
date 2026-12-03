import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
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
import { CasesService, type CaseType } from './cases.service.js';

/** Case types in URLs. */
const SLUGS: Record<string, CaseType> = {
  'risk-review': 'RISK_REVIEW',
  recovery: 'RECOVERY',
  kyc: 'KYC',
  kyb: 'KYB',
  dispute: 'DISPUTE',
  reconciliation: 'RECONCILIATION',
  closure: 'CLOSURE',
  'data-rights': 'DATA_RIGHTS',
  support: 'SUPPORT',
};
function caseType(slug: string): CaseType {
  const type = SLUGS[slug];
  if (!type) throw new ApiError('NOT_FOUND', 'Not found');
  return type;
}

const decisionSchema = z.strictObject({
  decision: z.enum([
    'CAPTURE',
    'RELEASE',
    'APPROVE',
    'REJECT',
    'TAKE',
    'NOTE',
    'CLOSE_NO_CREDIT',
    'LIFT_RESTRICTION',
    'REPLY',
    'CLOSE',
    'ANSWER',
  ]),
  note: z.string().trim().min(3).max(500),
});
const searchSchema = z.string().trim().min(4).max(40);

/** The work queues of the operations portal (ADR-0014): operations sessions only. */
@Controller('ops')
export class CasesController {
  constructor(private readonly cases: CasesService) {}

  @Get('queues/:type')
  @Access('operations-session')
  queue(@Param('type') type: string, @CurrentPrincipal() principal: Principal) {
    return this.cases.queue(requireSession(principal).userId, caseType(type));
  }

  @Get('search')
  @Access('operations-session')
  search(
    @Query('q') q: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    return this.cases.search(
      requireSession(principal).userId,
      parseBody(searchSchema, q),
      correlationId,
    );
  }

  /** Opens a case: shows the customer's data for it and logs the access. */
  @Get('cases/:type/:id')
  @Access('operations-session')
  open(
    @Param('type') type: string,
    @Param('id', UuidParam) id: string,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.cases.open(requireSession(principal).userId, caseType(type), id);
  }

  /** One-person decision on a case, after a fresh passkey check. */
  @Post('cases/:type/:id/decisions')
  @Access('recent-operations-session')
  @HttpCode(201)
  decide(
    @Param('type') type: string,
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(decisionSchema, body);
    return this.cases.decide(
      requireSession(principal).userId,
      caseType(type),
      id,
      input.decision,
      input.note,
      correlationId,
    );
  }
}
