import { Body, Controller, Get, Headers, Param, Post, Query, Res } from '@nestjs/common';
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
import { INVOICES_POLICY } from './invoices.policy.js';
import { InvoicesService } from './invoices.service.js';

const MAX_MINOR = 9_223_372_036_854_775_807n;
const amountMinor = z
  .string()
  .regex(/^[1-9]\d{0,18}$/)
  .transform((v) => BigInt(v))
  .refine((v) => v <= MAX_MINOR);

const lookupSchema = z.union([
  z.strictObject({ biller_id: uuid, reference: z.string().min(1).max(80) }),
  z.strictObject({ payment_link: z.string().min(1).max(200) }),
]);
const saleSchema = z.strictObject({
  organization_id: uuid,
  location_id: uuid,
  till_id: uuid.optional(),
  amount_minor: amountMinor,
  currency: z.string().regex(/^[A-Z]{3}$/),
  label: z.string().trim().min(1).max(120),
  reference: z.string().min(3).max(64).optional(),
  allow_partial: z.boolean().default(false),
  expires_in_seconds: z
    .number()
    .int()
    .min(60)
    .max(INVOICES_POLICY.saleMaxTtlSeconds)
    .default(INVOICES_POLICY.saleDefaultTtlSeconds),
});
const listSchema = z.strictObject({
  location_id: uuid.optional(),
  status: z.enum(['OPEN', 'PARTIALLY_PAID', 'PAID', 'CANCELLED']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const collectionsSchema = z.strictObject({
  location_id: uuid.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

/** Billers and invoices (spec ch. 18 "Factures"), and the Business views of a till (ch. 8). */
@Controller()
export class InvoicesController {
  constructor(
    private readonly invoices: InvoicesService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get('billers')
  @Access('session')
  billers() {
    return this.invoices.listBillers();
  }

  /** A biller reference or a payment link. Shows what is due; nothing is debited. */
  @Post('invoice-lookups')
  @Access('session')
  async lookup(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const input = parseBody(lookupSchema, body);
    const out =
      'payment_link' in input
        ? await this.invoices.lookupByLink(session.userId, input.payment_link)
        : await this.invoices.lookupByReference(session.userId, input.biller_id, input.reference);
    res.status(201);
    return out;
  }

  @Get('invoices/:id')
  @Access('session')
  get(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    return this.invoices.getForPayer(requireSession(principal).userId, id);
  }

  /** A payment request at a location, with its signed, expiring link (Business portal). */
  @Post('invoices')
  @Access('business-session')
  async create(
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const input = parseBody(saleSchema, body);
    const out = await this.idempotency.run(
      { userId: session.userId, route: 'POST /invoices', key, fingerprint: body },
      async () => ({
        status: 201,
        body: await this.invoices.createSale(
          session.userId,
          {
            organizationId: input.organization_id,
            locationId: input.location_id,
            tillId: input.till_id,
            amountMinor: input.amount_minor,
            currency: input.currency,
            label: input.label,
            reference: input.reference,
            allowPartial: input.allow_partial,
            ttlSeconds: input.expires_in_seconds,
          },
          correlationId,
        ),
      }),
    );
    res.status(out.status);
    return out.body;
  }

  @Get('organizations/:id/invoices')
  @Access('business-session')
  list(
    @Param('id', UuidParam) orgId: string,
    @Query() query: unknown,
    @CurrentPrincipal() principal: Principal,
  ) {
    const input = parseBody(listSchema, query);
    return this.invoices.listForOrganization(requireSession(principal).userId, orgId, {
      locationId: input.location_id,
      status: input.status,
      limit: input.limit,
    });
  }

  @Get('organizations/:id/collections')
  @Access('business-session')
  collections(
    @Param('id', UuidParam) orgId: string,
    @Query() query: unknown,
    @CurrentPrincipal() principal: Principal,
  ) {
    const input = parseBody(collectionsSchema, query);
    return this.invoices.collections(requireSession(principal).userId, orgId, {
      locationId: input.location_id,
      limit: input.limit,
    });
  }
}
