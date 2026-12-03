import { Body, Controller, Get, Headers, HttpCode, Param, Post, Res } from '@nestjs/common';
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
import { parseBody, UuidParam } from '../common/validation.js';
import { SUBJECT_KINDS, TOPICS } from './support.policy.js';
import { SupportService } from './support.service.js';

const message = z.string().trim().min(3).max(1000);
const openSchema = z.strictObject({
  subject_kind: z.enum(SUBJECT_KINDS),
  subject_id: uuid.optional(),
  topic: z.enum(TOPICS),
  message,
});
const replySchema = z.strictObject({ message });

/** Support cases of the customer (spec ch. 23, ADR-0023). None of these routes moves money. */
@Controller('support-cases')
export class SupportController {
  constructor(
    private readonly support: SupportService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post()
  @Access('session')
  async open(
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const userId = requireSession(principal).userId;
    const input = parseBody(openSchema, body);
    const out = await this.idempotency.run(
      { userId, route: 'POST /support-cases', key, fingerprint: body },
      async () => ({
        status: 201,
        body: await this.support.open(
          userId,
          {
            subjectKind: input.subject_kind,
            subjectId: input.subject_id,
            topic: input.topic,
            message: input.message,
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
  list(@CurrentPrincipal() principal: Principal) {
    return this.support.list(requireSession(principal).userId);
  }

  @Get(':id')
  @Access('session')
  get(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    return this.support.get(requireSession(principal).userId, id);
  }

  @Post(':id/messages')
  @Access('session')
  @HttpCode(201)
  reply(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(replySchema, body);
    return this.support.reply(requireSession(principal).userId, id, input.message, correlationId);
  }
}
