import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { z } from 'zod';
import { parseBody } from '../common/validation.js';
import {
  Access,
  CorrelationId,
  CurrentPrincipal,
  type Principal,
  requireSession,
} from './access.decorators.js';
import { DeviceLinksService } from './device-links.service.js';

const createSchema = z
  .strictObject({ audience: z.enum(['BUSINESS', 'AGENT']).default('BUSINESS') })
  .default({ audience: 'BUSINESS' });
const redeemSchema = z.strictObject({ code: z.string().trim().min(10).max(16) });

@Controller('auth/device-links')
export class DeviceLinksController {
  constructor(private readonly links: DeviceLinksService) {}

  /** Customer app, after a fresh passkey check: a one-time code for the portal or the agent app. */
  @Post()
  @Access('recent-session')
  @HttpCode(201)
  create(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(createSchema, body ?? {});
    return this.links.create(requireSession(principal), input.audience, correlationId);
  }

  /** Business portal: the code becomes a token that may register this computer's passkey only. */
  @Post('redeem')
  @Access('public')
  @HttpCode(200)
  redeem(@Body() body: unknown, @CorrelationId() correlationId: string | null) {
    return this.links.redeem(parseBody(redeemSchema, body).code, correlationId);
  }
}
