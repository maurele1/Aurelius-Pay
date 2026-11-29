import { Controller, Delete, Get, HttpCode, Param } from '@nestjs/common';
import { uuid } from '../common/schemas.js';
import { parseBody } from '../common/validation.js';
import {
  Access,
  CorrelationId,
  CurrentPrincipal,
  type Principal,
  requireSession,
} from './access.decorators.js';
import { DevicesService } from './devices.service.js';

@Controller('devices')
export class DevicesController {
  constructor(private readonly devices: DevicesService) {}

  @Get()
  @Access('session', 'business-session')
  list(@CurrentPrincipal() principal: Principal) {
    return this.devices.list(requireSession(principal));
  }

  @Delete(':id')
  @Access('session', 'business-session')
  @HttpCode(204)
  async revoke(
    @Param('id') id: string,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ): Promise<void> {
    await this.devices.revoke(requireSession(principal), parseBody(uuid, id), correlationId);
  }
}
