import { Body, Controller, Get, HttpCode, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import {
  Access,
  CorrelationId,
  CurrentPrincipal,
  type Principal,
  requireSession,
} from '../access/access.decorators.js';
import { uuid } from '../common/schemas.js';
import { parseBody } from '../common/validation.js';
import { AuditViewerService } from './audit-viewer.service.js';
import { DashboardService } from './dashboard.service.js';
import { FinanceService } from './finance.service.js';
import { RevenueService } from './revenue.service.js';

const isoDate = z.string().datetime({ offset: true });
const mismatchSchema = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/),
  difference_minor: z.string().regex(/^-?[1-9][0-9]{0,15}$/),
  description: z.string().trim().min(3).max(500),
});
/** A real calendar day (2026-02-30 is refused, not rolled over). */
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((d) => !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d));
const revenueSchema = z.strictObject({ from: day, to: day });
const auditSchema = z.strictObject({
  from: isoDate.optional(),
  to: isoDate.optional(),
  action: z
    .string()
    .regex(/^[A-Z_]{3,64}$/)
    .optional(),
  actor: uuid.optional(),
  object_type: z.string().min(1).max(64).optional(),
  object_id: z.string().min(1).max(128).optional(),
  before: z
    .string()
    .regex(/^[1-9][0-9]{0,18}$/)
    .optional(),
});
const accessSchema = z.strictObject({
  from: isoDate.optional(),
  to: isoDate.optional(),
  staff: uuid.optional(),
  subject: uuid.optional(),
  case_type: z
    .string()
    .regex(/^[A-Z_]{3,40}$/)
    .optional(),
  before: z
    .string()
    .regex(/^[1-9][0-9]{0,18}$/)
    .optional(),
});

/** Finance and audit in the operations portal (ADR-0015): operations sessions only. */
@Controller('ops')
export class FinanceController {
  constructor(
    private readonly finance: FinanceService,
    private readonly viewer: AuditViewerService,
    private readonly revenue: RevenueService,
    private readonly dashboard: DashboardService,
  ) {}

  /** Revenue for a period of business dates (TC-E09): customer funds and taxes kept apart. */
  @Get('finance/revenue')
  @Access('operations-session')
  revenueReport(
    @Query() query: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(revenueSchema, query);
    return this.revenue.report(
      requireSession(principal).userId,
      input.from,
      input.to,
      correlationId,
    );
  }

  /** Business and security indicators for a period (spec ch. 24): counts and rates, no person. */
  @Get('dashboard')
  @Access('operations-session')
  dashboardReport(
    @Query() query: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    const input = parseBody(revenueSchema, query);
    return this.dashboard.report(
      requireSession(principal).userId,
      input.from,
      input.to,
      correlationId,
    );
  }

  @Get('pricing/rules')
  @Access('operations-session')
  rules(@CurrentPrincipal() principal: Principal) {
    return this.finance.rules(requireSession(principal).userId);
  }

  @Get('ledger-checks')
  @Access('operations-session')
  checks(@CurrentPrincipal() principal: Principal) {
    return this.finance.checkRuns(requireSession(principal).userId);
  }

  /** FINANCE reports a partner settlement that does not match; it opens an item, moves nothing. */
  @Post('reconciliation-items')
  @Access('recent-operations-session')
  @HttpCode(201)
  report(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    return this.finance.reportMismatch(
      requireSession(principal).userId,
      parseBody(mismatchSchema, body),
      correlationId,
    );
  }

  @Get('audit/events')
  @Access('operations-session')
  events(
    @Query() query: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    return this.viewer.events(
      requireSession(principal).userId,
      parseBody(auditSchema, query),
      correlationId,
    );
  }

  @Get('audit/access')
  @Access('operations-session')
  access(
    @Query() query: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
  ) {
    return this.viewer.access(
      requireSession(principal).userId,
      parseBody(accessSchema, query),
      correlationId,
    );
  }

  @Get('audit/events/export')
  @Access('recent-operations-session')
  async exportEvents(
    @Query() query: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const csv = await this.viewer.exportEvents(
      requireSession(principal).userId,
      parseBody(auditSchema, query),
      correlationId,
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="audit-events.csv"');
    return csv;
  }

  @Get('audit/access/export')
  @Access('recent-operations-session')
  async exportAccess(
    @Query() query: unknown,
    @CurrentPrincipal() principal: Principal,
    @CorrelationId() correlationId: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const csv = await this.viewer.exportAccess(
      requireSession(principal).userId,
      parseBody(accessSchema, query),
      correlationId,
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="staff-access.csv"');
    return csv;
  }
}
