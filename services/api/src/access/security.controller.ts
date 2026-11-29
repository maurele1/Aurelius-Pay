import { Body, Controller, HttpCode, Inject, Post } from '@nestjs/common';
import type pg from 'pg';
import { z } from 'zod';
import { AccountsService } from '../accounts/accounts.service.js';
import { ApiError } from '../common/api-error.js';
import { inTransaction } from '../common/db.js';
import { pin } from '../common/schemas.js';
import { parseBody } from '../common/validation.js';
import { PG_POOL } from '../tokens.js';
import {
  Access,
  CorrelationId,
  CurrentPrincipal,
  type Principal,
  requireSession,
} from './access.decorators.js';
import { BackupCodesService } from './backup-codes.service.js';
import { PinService } from './pin.service.js';

// The PIN fields are validated for shape only here; strength and equality are checked in PinService
// so that the error never echoes the value.
const pinString = z.string().max(16);
const createSchema = z.strictObject({ pin: pinString, pin_confirmation: pinString });
const changeSchema = z.strictObject({
  current_pin: pin,
  new_pin: pinString,
  new_pin_confirmation: pinString,
});

@Controller('security')
export class SecurityController {
  constructor(
    private readonly pins: PinService,
    private readonly backupCodes: BackupCodesService,
    private readonly accounts: AccountsService,
    @Inject(PG_POOL) private readonly pool: pg.Pool,
  ) {}

  /** First PIN, or a new PIN right after an account recovery. */
  @Post('pin')
  @Access('session')
  @HttpCode(201)
  async createPin(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const session = requireSession(principal);
    const input = parseBody(createSchema, body);
    await this.pins.setPin(session.userId, input.pin, input.pin_confirmation, {
      allowReset: session.viaRecovery,
      correlationId,
    });
    await inTransaction(this.pool, (db) =>
      this.accounts.tryActivate(db, session.userId, correlationId),
    );
    return { pin_set: true };
  }

  @Post('pin/change')
  @Access('recent-session')
  @HttpCode(200)
  async changePin(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const session = requireSession(principal);
    const input = parseBody(changeSchema, body);
    await this.pins.changePin(
      session.userId,
      input.current_pin,
      input.new_pin,
      input.new_pin_confirmation,
      correlationId,
    );
    return { pin_changed: true };
  }

  /** New set of single-use recovery codes, shown once. Replaces any unused previous set. */
  @Post('backup-codes')
  @Access('recent-session')
  @HttpCode(201)
  async backupCodesCreate(
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const session = requireSession(principal);
    if (!(await this.pins.hasPin(session.userId))) {
      throw new ApiError('IDENTITY_REQUIRED', 'Create your payment PIN first');
    }
    return { backup_codes: await this.backupCodes.generate(session.userId, correlationId) };
  }
}
