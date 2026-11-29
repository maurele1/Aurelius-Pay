import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import {
  Access,
  CorrelationId,
  CurrentPrincipal,
  type Principal,
} from '../access/access.decorators.js';
import { uuid } from '../common/schemas.js';
import { parseBody } from '../common/validation.js';
import { RegistrationService } from './registration.service.js';

const createSchema = z.strictObject({
  language: z.enum(['fr', 'en']),
  country: z.string().regex(/^[A-Z]{2}$/),
  terms_version: z.string().min(1).max(32),
  email: z.email().max(254).optional(),
});

const identitySchema = z.strictObject({
  given_name: z.string().trim().min(1).max(100),
  family_name: z.string().trim().min(1).max(100),
  birth_date: z.iso.date(),
  document_type: z.enum(['NATIONAL_ID', 'PASSPORT', 'RESIDENCE_PERMIT']),
  document_number: z
    .string()
    .trim()
    .min(4)
    .max(32)
    .regex(/^[A-Za-z0-9 -]+$/),
});

@Controller('registrations')
export class RegistrationsController {
  constructor(private readonly registrations: RegistrationService) {}

  @Post()
  @Access('public')
  @HttpCode(201)
  create(@Body() body: unknown, @CorrelationId() correlationId: string | null) {
    const input = parseBody(createSchema, body);
    return this.registrations.create(
      {
        language: input.language,
        country: input.country,
        termsVersion: input.terms_version,
        ...(input.email ? { email: input.email } : {}),
      },
      correlationId,
    );
  }

  @Post(':id/identity')
  @Access('session')
  @HttpCode(200)
  submitIdentity(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const regId = parseBody(uuid, id);
    const input = parseBody(identitySchema, body);
    return this.registrations.submitIdentity(
      principal,
      regId,
      {
        givenName: input.given_name,
        familyName: input.family_name,
        birthDate: input.birth_date,
        documentType: input.document_type,
        documentNumber: input.document_number,
      },
      correlationId,
    );
  }

  @Get(':id/status')
  @Access('session', 'registration')
  status(@Param('id') id: string, @CurrentPrincipal() principal: Principal) {
    return this.registrations.status(principal, parseBody(uuid, id));
  }
}
