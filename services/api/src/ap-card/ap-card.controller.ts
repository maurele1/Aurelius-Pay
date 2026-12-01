import { Controller, Get } from '@nestjs/common';
import {
  Access,
  CurrentPrincipal,
  type Principal,
  requireSession,
} from '../access/access.decorators.js';
import { ApCardService } from './ap-card.service.js';

@Controller()
export class ApCardController {
  constructor(private readonly card: ApCardService) {}

  @Get('ap-card')
  @Access('session')
  get(@CurrentPrincipal() principal: Principal) {
    return this.card.card(requireSession(principal).userId);
  }
}
