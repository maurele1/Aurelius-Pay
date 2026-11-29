import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import {
  Access,
  CorrelationId,
  CurrentPrincipal,
  type Principal,
  requireSession,
} from '../access/access.decorators.js';
import { ApiError } from '../common/api-error.js';
import { IdempotencyService } from '../common/idempotency.service.js';
import { authenticationResponse, pin, uuid } from '../common/schemas.js';
import { sha256Hex } from '../common/stable-json.js';
import { parseBody, UuidParam } from '../common/validation.js';
import { FundingService } from './funding.service.js';
import { PAYROLL_POLICY } from './payroll.policy.js';
import { PayrollService } from './payroll.service.js';

const MAX_MINOR = 9_223_372_036_854_775_807n;
const amountMinor = z
  .string()
  .regex(/^[1-9]\d{0,18}$/)
  .transform((v) => BigInt(v))
  .refine((v) => v <= MAX_MINOR);

const batchSchema = z.strictObject({
  organization_id: uuid,
  period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  label: z.string().trim().min(2).max(80).optional(),
});
const approveSchema = z.strictObject({
  version_no: z.number().int().min(1),
  content_hash: z.string().regex(/^[0-9a-f]{64}$/),
});
const itemsQuery = z.strictObject({
  version: z.coerce.number().int().min(1).optional(),
  status: z.enum(['PENDING', 'SKIPPED', 'PAID', 'FAILED']).optional(),
});
const exportQuery = z.strictObject({ version: z.coerce.number().int().min(1).optional() });
const listQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const pinSchema = z.strictObject({ pin });
const authorizationSchema = z.strictObject({
  item_hash: z.string().regex(/^[0-9a-f]{64}$/),
  challenge_id: uuid,
  pin_verification_token: z.string().min(1).max(128),
  device_assertion: authenticationResponse,
});
const fundingSchema = z.strictObject({ amount_minor: amountMinor });

/** Reads a text/csv body as UTF-8, refusing it beyond the file limit before it is all read. */
async function readCsv(req: Request): Promise<string> {
  const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  if (type !== 'text/csv') {
    throw new ApiError('VALIDATION_FAILED', 'Send the payroll file as text/csv', {
      fields: ['file'],
    });
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > PAYROLL_POLICY.maxFileBytes) {
      throw new ApiError('VALIDATION_FAILED', 'The payroll file is too large', {
        fields: ['file'],
        file_error: 'FILE_TOO_LARGE',
        max_bytes: PAYROLL_POLICY.maxFileBytes,
      });
    }
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf-8', { fatal: true });
  try {
    return text.decode(Buffer.concat(chunks));
  } catch {
    throw new ApiError('VALIDATION_FAILED', 'The payroll file must be UTF-8', {
      fields: ['file'],
      file_error: 'ENCODING_INVALID',
    });
  }
}

/** Payroll and employer funding (spec ch. 18 "Salaires"), from the Business portal only. */
@Controller()
export class PayrollController {
  constructor(
    private readonly payroll: PayrollService,
    private readonly funding: FundingService,
    private readonly idempotency: IdempotencyService,
  ) {}

  // ---- Funding (SIMULATED bank) ----------------------------------------------------------

  @Post('organizations/:id/funding-requests')
  @Access('business-session')
  async requestFunding(
    @Param('id', UuidParam) orgId: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const input = parseBody(fundingSchema, body);
    const out = await this.idempotency.run(
      {
        userId: session.userId,
        route: 'POST /organizations/{id}/funding-requests',
        key,
        fingerprint: { organization_id: orgId, body },
      },
      async () => ({
        status: 201,
        body: await this.funding.create(
          session.userId,
          orgId,
          { amountMinor: input.amount_minor },
          correlationId,
        ),
      }),
    );
    res.status(out.status);
    return out.body;
  }

  @Get('organizations/:id/funding-requests')
  @Access('business-session')
  listFunding(
    @Param('id', UuidParam) orgId: string,
    @Query() query: unknown,
    @CurrentPrincipal() principal: Principal,
  ) {
    const input = parseBody(listQuery, query);
    return this.funding.list(requireSession(principal).userId, orgId, input.limit);
  }

  @Get('funding-requests/:id')
  @Access('business-session')
  getFunding(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    return this.funding.get(requireSession(principal).userId, id);
  }

  // ---- Batches -----------------------------------------------------------------------------

  /** The documented file format, as an empty template to download. */
  @Get('payroll-template')
  @Access('business-session')
  template(@Res({ passthrough: true }) res: Response) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="modele-paie.csv"');
    return this.payroll.template();
  }

  @Post('payroll-batches')
  @Access('business-session')
  async createBatch(
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const input = parseBody(batchSchema, body);
    const out = await this.idempotency.run(
      { userId: session.userId, route: 'POST /payroll-batches', key, fingerprint: body },
      async () => ({
        status: 201,
        body: await this.payroll.createBatch(
          session.userId,
          { orgId: input.organization_id, period: input.period, label: input.label },
          correlationId,
        ),
      }),
    );
    res.status(out.status);
    return out.body;
  }

  @Get('organizations/:id/payroll-batches')
  @Access('business-session')
  listBatches(
    @Param('id', UuidParam) orgId: string,
    @Query() query: unknown,
    @CurrentPrincipal() principal: Principal,
  ) {
    const input = parseBody(listQuery, query);
    return this.payroll.list(requireSession(principal).userId, orgId, input.limit);
  }

  @Get('payroll-batches/:id')
  @Access('business-session')
  getBatch(@Param('id', UuidParam) id: string, @CurrentPrincipal() principal: Principal) {
    return this.payroll.get(requireSession(principal).userId, id);
  }

  /** A payroll file (text/csv): a new version that supersedes the previous one. */
  @Post('payroll-batches/:id/versions')
  @Access('business-session')
  async upload(
    @Param('id', UuidParam) id: string,
    @Req() req: Request,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const csv = await readCsv(req);
    const out = await this.idempotency.run(
      {
        userId: session.userId,
        route: 'POST /payroll-batches/{id}/versions',
        key,
        fingerprint: { batch_id: id, file_sha256: sha256Hex(csv) },
      },
      async () => ({
        status: 201,
        body: await this.payroll.uploadVersion(session.userId, id, csv, correlationId),
      }),
    );
    res.status(out.status);
    return out.body;
  }

  @Post('payroll-batches/:id/validate')
  @Access('business-session')
  @HttpCode(200)
  validate(
    @Param('id', UuidParam) id: string,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    return this.payroll.validate(requireSession(principal).userId, id, correlationId);
  }

  @Post('payroll-batches/:id/approve')
  @Access('business-session')
  @HttpCode(200)
  approve(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(approveSchema, body);
    return this.payroll.approve(
      requireSession(principal).userId,
      id,
      { versionNo: input.version_no, contentHash: input.content_hash },
      correlationId,
    );
  }

  @Get('payroll-batches/:id/items')
  @Access('business-session')
  items(
    @Param('id', UuidParam) id: string,
    @Query() query: unknown,
    @CurrentPrincipal() principal: Principal,
  ) {
    const input = parseBody(itemsQuery, query);
    return this.payroll.listItems(requireSession(principal).userId, id, {
      versionNo: input.version,
      status: input.status,
    });
  }

  /** Results as CSV; cells that a spreadsheet would read as a formula are neutralized. */
  @Get('payroll-batches/:id/export')
  @Access('business-session')
  async export(
    @Param('id', UuidParam) id: string,
    @Query() query: unknown,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) res: Response,
  ) {
    const input = parseBody(exportQuery, query);
    const out = await this.payroll.export(requireSession(principal).userId, id, input.version);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    return out.body;
  }

  // ---- Paying a line ---------------------------------------------------------------------

  /** The approver's own PIN, for this line only; returns the passkey challenge to sign. */
  @Post('payroll-items/:id/pin-verifications')
  @Access('business-session')
  @HttpCode(201)
  verifyPin(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(pinSchema, body);
    return this.payroll.verifyPin(requireSession(principal), id, input.pin, correlationId);
  }

  @Post('payroll-items/:id/authorizations')
  @Access('business-session')
  async authorize(
    @Param('id', UuidParam) id: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const session = requireSession(principal);
    const input = parseBody(authorizationSchema, body);
    const out = await this.idempotency.run(
      {
        userId: session.userId,
        route: 'POST /payroll-items/{id}/authorizations',
        key,
        fingerprint: { payroll_item_id: id, body },
      },
      async () => ({
        status: 201,
        body: await this.payroll.authorize(
          session,
          id,
          {
            itemHash: input.item_hash,
            challengeId: input.challenge_id,
            pinVerificationToken: input.pin_verification_token,
            deviceAssertion: input.device_assertion as never,
          },
          correlationId,
        ),
      }),
    );
    res.status(out.status);
    return out.body;
  }
}
