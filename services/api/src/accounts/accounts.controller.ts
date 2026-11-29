import { Controller, Get, Param } from '@nestjs/common';
import {
  Access,
  CurrentPrincipal,
  type Principal,
  requireSession,
} from '../access/access.decorators.js';
import { uuid } from '../common/schemas.js';
import { parseBody } from '../common/validation.js';
import { AccountsService } from './accounts.service.js';

@Controller('accounts')
export class AccountsController {
  constructor(private readonly accounts: AccountsService) {}

  @Get()
  @Access('session')
  async list(@CurrentPrincipal() principal: Principal) {
    return { accounts: await this.accounts.listForUser(requireSession(principal).userId) };
  }

  @Get(':id')
  @Access('session')
  get(@Param('id') id: string, @CurrentPrincipal() principal: Principal) {
    return this.accounts.getForUser(requireSession(principal).userId, parseBody(uuid, id));
  }

  @Get(':id/balance')
  @Access('session')
  balance(@Param('id') id: string, @CurrentPrincipal() principal: Principal) {
    return this.accounts.balanceForUser(requireSession(principal).userId, parseBody(uuid, id));
  }
}
