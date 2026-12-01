import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import {
  Access,
  CorrelationId,
  CurrentPrincipal,
  type Principal,
  requireSession,
} from '../access/access.decorators.js';
import { uuid } from '../common/schemas.js';
import { parseBody } from '../common/validation.js';
import { type Participant, ProximityService } from './proximity.service.js';

const MAX_MINOR = 9_223_372_036_854_775_807n;
const amountMinor = z
  .string()
  .regex(/^[1-9]\d{0,18}$/)
  .transform((v) => BigInt(v))
  .refine((v) => v <= MAX_MINOR);

const createSchema = z.strictObject({
  channel: z.enum(['QR', 'BLE']).default('QR'),
  // Optional: a business account where the caller sells; by default their own account.
  account_id: uuid.optional(),
});
const joinSchema = z.strictObject({
  // Format checked by the service, so a malformed reference is counted by the rate limit too.
  reference: z.string().min(1).max(64),
  account_id: uuid.optional(),
});
const roleSchema = z.strictObject({
  role: z.enum(['PAY', 'RECEIVE']),
  amount_minor: amountMinor.optional(),
});

function participant(principal: Principal): Participant {
  const s = requireSession(principal);
  return { userId: s.userId, credentialId: s.credentialId };
}

/** Proximity sessions of the AP card (ADR-0020). None of these routes moves money. */
@Controller('proximity-sessions')
export class ProximityController {
  constructor(private readonly sessions: ProximityService) {}

  @Post()
  @Access('session')
  create(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(createSchema, body ?? {});
    return this.sessions.create(
      participant(principal),
      { channel: input.channel, accountId: input.account_id },
      correlationId,
    );
  }

  @Post('join')
  @Access('session')
  @HttpCode(200)
  join(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(joinSchema, body);
    return this.sessions.join(
      participant(principal),
      { reference: input.reference.trim().toUpperCase(), accountId: input.account_id },
      correlationId,
    );
  }

  @Get(':id')
  @Access('session')
  get(@Param('id') id: string, @CurrentPrincipal() principal: Principal) {
    return this.sessions.get(participant(principal), parseBody(uuid, id));
  }

  @Post(':id/role')
  @Access('session')
  @HttpCode(200)
  role(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(roleSchema, body);
    return this.sessions.chooseRole(
      participant(principal),
      parseBody(uuid, id),
      { role: input.role, amountMinor: input.amount_minor },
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
    return this.sessions.cancel(participant(principal), parseBody(uuid, id), correlationId);
  }
}
