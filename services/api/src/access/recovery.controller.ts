import { Body, Controller, Get, Headers, HttpCode, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { uuid } from '../common/schemas.js';
import { parseBody } from '../common/validation.js';
import { Access, CorrelationId } from './access.decorators.js';
import { RecoveryService } from './recovery.service.js';

const createSchema = z.strictObject({
  account_number: z.string().min(4).max(40),
  backup_code: z.string().min(16).max(32).optional(),
});
const caseSecret = z.string().min(10).max(80);
const evidenceSchema = z.strictObject({
  case_secret: caseSecret,
  note: z.string().trim().min(1).max(1000),
});
const tokenSchema = z.strictObject({ case_secret: caseSecret });

@Controller('recovery-cases')
export class RecoveryController {
  constructor(private readonly recovery: RecoveryService) {}

  @Post()
  @Access('public')
  @HttpCode(201)
  create(@Body() body: unknown, @CorrelationId() correlationId: string | null) {
    const input = parseBody(createSchema, body);
    return this.recovery.create(
      {
        accountNumber: input.account_number,
        ...(input.backup_code ? { backupCode: input.backup_code } : {}),
      },
      correlationId,
    );
  }

  @Post(':id/evidence')
  @Access('public')
  @HttpCode(200)
  evidence(@Param('id') id: string, @Body() body: unknown) {
    const input = parseBody(evidenceSchema, body);
    return this.recovery.addEvidence(parseBody(uuid, id), input.case_secret, input.note);
  }

  /** The recovery token of an approved identity review, once, with the case secret. */
  @Post(':id/token')
  @Access('public')
  @HttpCode(201)
  token(
    @Param('id') id: string,
    @Body() body: unknown,
    @CorrelationId() correlationId: string | null,
  ) {
    return this.recovery.collectToken(
      parseBody(uuid, id),
      parseBody(tokenSchema, body).case_secret,
      correlationId,
    );
  }

  /** The secret travels in a header, never in the URL (kept out of access logs). */
  @Get(':id/status')
  @Access('public')
  status(@Param('id') id: string, @Headers('x-recovery-case-secret') secret: string | undefined) {
    return this.recovery.status(parseBody(uuid, id), secret ?? '');
  }
}
