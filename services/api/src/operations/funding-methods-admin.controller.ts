import { Controller, Get } from '@nestjs/common';
import {
  Access,
  CurrentPrincipal,
  type Principal,
  requireSession,
} from '../access/access.decorators.js';
import { FundingMethodsAdminService } from './funding-methods-admin.service.js';

/**
 * Funding methods per country in the operations portal (ADR-0028). A change is a two-person
 * request (POST /ops/requests, kind FUNDING_METHOD_CHANGE).
 */
@Controller('ops/funding-methods')
export class FundingMethodsAdminController {
  constructor(private readonly fundingMethods: FundingMethodsAdminService) {}

  @Get()
  @Access('operations-session')
  list(@CurrentPrincipal() principal: Principal) {
    return this.fundingMethods.list(requireSession(principal).userId);
  }
}
