import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import {
  Access,
  CorrelationId,
  CurrentPrincipal,
  type Principal,
  requireSession,
} from '../access/access.decorators.js';
import { pin, uuid } from '../common/schemas.js';
import { parseBody } from '../common/validation.js';
import { ClosureService } from './closure.service.js';
import { DataRightsService } from './data-rights.service.js';

const closureSchema = z.strictObject({
  pin,
  reason: z.string().trim().min(1).max(500).optional(),
});
const requestSchema = z.strictObject({
  kind: z.enum(['RECTIFICATION', 'ERASURE']),
  details: z.string().trim().min(3).max(1000),
});

/** Account closure and data rights for the holder (spec ch. 5, 21; ADR-0016). */
@Controller()
export class PrivacyController {
  constructor(
    private readonly closures: ClosureService,
    private readonly rights: DataRightsService,
  ) {}

  @Get('accounts/:id/closure')
  @Access('session')
  closureStatus(@Param('id') id: string, @CurrentPrincipal() principal: Principal) {
    return this.closures.status(requireSession(principal).userId, parseBody(uuid, id));
  }

  /** Asks to close: PIN, a recent passkey login, an empty account and nothing open. */
  @Post('accounts/:id/closure')
  @Access('recent-session')
  @HttpCode(201)
  requestClosure(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(closureSchema, body);
    return this.closures.request(
      requireSession(principal).userId,
      parseBody(uuid, id),
      input.pin,
      input.reason ?? null,
      correlationId,
    );
  }

  @Post('accounts/:id/closure/cancel')
  @Access('recent-session')
  @HttpCode(200)
  cancelClosure(
    @Param('id') id: string,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    return this.closures.cancel(
      requireSession(principal).userId,
      parseBody(uuid, id),
      correlationId,
    );
  }

  /** Everything the platform holds about the holder, as JSON (access and portability). */
  @Get('privacy/export')
  @Access('recent-session')
  export(@CurrentPrincipal() principal: Principal, @CorrelationId() correlationId: string | null) {
    return this.rights.export(requireSession(principal).userId, correlationId);
  }

  @Get('privacy/requests')
  @Access('session')
  listRequests(@CurrentPrincipal() principal: Principal) {
    return this.rights.list(requireSession(principal).userId);
  }

  /** A rectification or erasure request, answered by compliance. */
  @Post('privacy/requests')
  @Access('session')
  @HttpCode(201)
  createRequest(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(requestSchema, body);
    return this.rights.create(
      requireSession(principal).userId,
      input.kind,
      input.details,
      correlationId,
    );
  }
}
