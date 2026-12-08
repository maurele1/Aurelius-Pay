import { Controller, Get } from '@nestjs/common';
import { Access } from '../access/access.decorators.js';
import { CountriesService } from './countries.service.js';

/** Where accounts can be opened (ADR-0026). Public: the signup screen shows this list. */
@Controller('countries')
export class CountriesController {
  constructor(private readonly countries: CountriesService) {}

  @Get()
  @Access('public')
  async list() {
    const all = await this.countries.list();
    return {
      countries: all
        .filter((c) => c.openingEnabled)
        .map((c) => ({
          code: c.code,
          currency: c.currency,
          currency_decimals: c.currencyDecimals,
          time_zone: c.timeZone,
        })),
    };
  }
}
