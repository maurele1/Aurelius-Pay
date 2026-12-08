import { Controller, Get } from '@nestjs/common';
import {
  Access,
  CurrentPrincipal,
  type Principal,
  requireSession,
} from '../access/access.decorators.js';
import { CountriesAdminService } from './countries-admin.service.js';

/**
 * Countries in the operations portal (ADR-0027): their opening, partner bank, domain and hosting.
 * A change is a two-person request (POST /ops/requests, kind COUNTRY_CHANGE).
 */
@Controller('ops/countries')
export class CountriesAdminController {
  constructor(private readonly countries: CountriesAdminService) {}

  @Get()
  @Access('operations-session')
  list(@CurrentPrincipal() principal: Principal) {
    return this.countries.list(requireSession(principal).userId);
  }
}
