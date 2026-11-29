import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import {
  Access,
  CorrelationId,
  CurrentPrincipal,
  type Principal,
  requireSession,
} from '../access/access.decorators.js';
import { IdempotencyService } from '../common/idempotency.service.js';
import { uuid } from '../common/schemas.js';
import { parseBody, UuidParam } from '../common/validation.js';
import { LocationsService } from './locations.service.js';
import { OrganizationsService } from './organizations.service.js';

const text = (min: number, max: number) => z.string().trim().min(min).max(max);

const organizationSchema = z.strictObject({
  legal_name: text(2, 120),
  trade_name: text(2, 80).optional(),
  registration_number: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9/ .-]{3,40}$/),
  country: z.string().regex(/^[A-Z]{2}$/),
  address: text(3, 200),
});
const locationSchema = z.strictObject({
  name: text(2, 80),
  address: text(3, 200),
  city: text(2, 80),
  services: z
    .array(z.enum(['SALES', 'INVOICES', 'CASH']))
    .min(1)
    .max(3),
  /** For a CASH location (agent point): shown to customers looking for an agent. */
  opening_hours: text(3, 120).optional(),
});
const tillSchema = z.strictObject({ label: text(1, 40) });
const membershipSchema = z.strictObject({
  account_number: z
    .string()
    .transform((v) => v.replace(/\s+/g, '').toUpperCase())
    .pipe(z.string().regex(/^AP[A-Z]{2}\d{16}$/)),
  role: z.enum(['OWNER', 'MANAGER', 'CASHIER', 'PAYROLL_PREPARER', 'PAYROLL_APPROVER']),
  location_id: uuid.optional(),
});
const revokeSchema = z.strictObject({ reason: text(3, 200) });

/** Business portal routes (spec ch. 18 "Business"). Customer-app sessions cannot reach them. */
@Controller('organizations')
export class OrganizationsController {
  constructor(
    private readonly orgs: OrganizationsService,
    private readonly locations: LocationsService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post()
  @Access('recent-business-session')
  async create(
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const input = parseBody(organizationSchema, body);
    const out = await this.idempotency.run(
      { userId: session.userId, route: 'POST /organizations', key, fingerprint: body },
      async () => ({
        status: 201,
        body: await this.orgs.create(
          session.userId,
          {
            legalName: input.legal_name,
            tradeName: input.trade_name,
            registrationNumber: input.registration_number,
            country: input.country,
            address: input.address,
          },
          correlationId,
        ),
      }),
    );
    res.status(out.status);
    return out.body;
  }

  @Get()
  @Access('business-session', 'agent-session')
  list(@CurrentPrincipal() principal: Principal) {
    return this.orgs.listMine(requireSession(principal).userId);
  }

  @Get(':id')
  @Access('business-session', 'agent-session')
  get(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    return this.orgs.get(requireSession(principal).userId, id);
  }

  @Get(':id/balance')
  @Access('business-session')
  balance(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    return this.orgs.balance(requireSession(principal).userId, id);
  }

  @Get(':id/locations')
  @Access('business-session', 'agent-session')
  listLocations(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    return this.locations.list(requireSession(principal).userId, id);
  }

  @Post(':id/locations')
  @Access('business-session')
  @HttpCode(201)
  createLocation(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    return this.locations.create(
      requireSession(principal).userId,
      id,
      parseBody(locationSchema, body),
      correlationId,
    );
  }

  @Get(':id/locations/:locationId/tills')
  @Access('business-session')
  listTills(
    @Param('id', UuidParam) id: string,
    @Param('locationId', UuidParam) locationId: string,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.locations.listTills(requireSession(principal).userId, id, locationId);
  }

  @Post(':id/locations/:locationId/tills')
  @Access('business-session')
  @HttpCode(201)
  createTill(
    @Param('id', UuidParam) id: string,
    @Param('locationId', UuidParam) locationId: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    return this.locations.createTill(
      requireSession(principal).userId,
      id,
      locationId,
      parseBody(tillSchema, body).label,
      correlationId,
    );
  }

  @Get(':id/memberships')
  @Access('business-session')
  listMembers(
    @Param('id', UuidParam) id: string,
    @Query('include_revoked') includeRevoked: string | undefined,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.orgs.listMembers(requireSession(principal).userId, id, includeRevoked === 'true');
  }

  /** Granting access is sensitive: it needs a recent passkey check. */
  @Post(':id/memberships')
  @Access('recent-business-session')
  @HttpCode(201)
  grant(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(membershipSchema, body);
    return this.orgs.grant(
      requireSession(principal).userId,
      id,
      { accountNumber: input.account_number, role: input.role, locationId: input.location_id },
      correlationId,
    );
  }

  @Delete(':id/memberships/:membershipId')
  @Access('recent-business-session')
  @HttpCode(204)
  async revoke(
    @Param('id', UuidParam) id: string,
    @Param('membershipId', UuidParam) membershipId: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ): Promise<void> {
    await this.orgs.revoke(
      requireSession(principal).userId,
      id,
      membershipId,
      parseBody(revokeSchema, body).reason,
      correlationId,
    );
  }
}
