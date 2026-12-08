import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import { Access } from '../access/access.decorators.js';
import { parseBody } from '../common/validation.js';
import { FundingMethodsService } from './funding-methods.service.js';

const querySchema = z.strictObject({ country: z.string().regex(/^[A-Z]{2}$/) });

/**
 * The ways to fund an account in a country (ADR-0028). Public, like GET /countries: it names
 * methods and whether they are simulated, never a key or a customer's data.
 */
@Controller('funding-methods')
export class FundingController {
  constructor(private readonly methods: FundingMethodsService) {}

  @Get()
  @Access('public')
  async list(@Query() query: unknown) {
    const { country } = parseBody(querySchema, query);
    const open = await this.methods.open(country);
    return {
      country,
      funding_methods: open.map((m) => ({
        method: m.method,
        provider_name: m.providerName,
        simulation: m.simulation,
      })),
    };
  }
}
