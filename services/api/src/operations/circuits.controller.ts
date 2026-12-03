import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import {
  Access,
  CorrelationId,
  CurrentPrincipal,
  type Principal,
  requireSession,
} from '../access/access.decorators.js';
import { parseBody } from '../common/validation.js';
import { CIRCUITS, CircuitsService } from './circuits.service.js';

const circuitSchema = z.enum(CIRCUITS);
const stopSchema = z.strictObject({ reason: z.string().trim().min(5).max(500) });

/**
 * Emergency stop per circuit in the operations portal (spec ch. 22, ADR-0024). Reopening is a
 * two-person request (POST /ops/requests, kind CIRCUIT_REOPEN).
 */
@Controller('ops/circuits')
export class CircuitsController {
  constructor(private readonly circuits: CircuitsService) {}

  @Get()
  @Access('operations-session')
  list(@CurrentPrincipal() principal: Principal) {
    return this.circuits.list(requireSession(principal).userId);
  }

  @Get(':circuit/events')
  @Access('operations-session')
  history(@Param('circuit') circuit: string, @CurrentPrincipal() principal: Principal) {
    return this.circuits.history(
      requireSession(principal).userId,
      parseBody(circuitSchema, circuit),
    );
  }

  /** One authorized person stops a circuit at once; a fresh passkey check is needed. */
  @Post(':circuit/stop')
  @Access('recent-operations-session')
  @HttpCode(201)
  stop(
    @Param('circuit') circuit: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    return this.circuits.stop(
      requireSession(principal).userId,
      parseBody(circuitSchema, circuit),
      parseBody(stopSchema, body).reason,
      correlationId,
    );
  }
}
