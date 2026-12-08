import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/api-error.js';
import type { Queryable } from '../common/audit.service.js';
import type { AppConfig } from '../config.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import type { FeeRule, Rounding, TaxRule } from './pricing.js';
import type { OperationType } from './views.js';

/** Every priced operation: payments, refunds (ADR-0007), cash (ADR-0008/9), payroll (ADR-0011). */
export type PricedOperation =
  | OperationType
  | 'REFUND'
  | 'CASH_DEPOSIT'
  | 'CASH_WITHDRAWAL'
  | 'PAYROLL'
  // Top-up by mobile money (ADR-0029).
  | 'WALLET_TOPUP'
  | 'CARD_TOPUP'
  | 'INBOUND_TRANSFER';

export interface PricingContext {
  operationType: PricedOperation;
  country: string;
  currency: string;
  principalMinor: bigint;
}

export interface ApplicableRules {
  fee: FeeRule;
  taxes: TaxRule[];
}

/**
 * Finds the approved, effective fee and tax rules for an operation (spec ch. 13). Missing or
 * ambiguous configuration is an error, never a silent zero. Placeholder (fictional) rules are
 * ignored in production, and the API refuses to start there while any is active.
 */
@Injectable()
export class PricingService implements OnModuleInit {
  private readonly logger = new Logger('Pricing');

  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.config.appEnv !== 'production') {
      // Outside production, fictional rules are allowed; every quote they price says simulation.
      this.logger.warn(
        'SIMULATION: fictional placeholder pricing rules are allowed in this environment',
      );
      return;
    }
    const { rows } = await this.pool.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM app.fee_rules WHERE placeholder AND approved_by IS NOT NULL
                 AND (effective_to IS NULL OR effective_to > now()))
            + (SELECT count(*) FROM app.tax_rules WHERE placeholder AND approved_by IS NOT NULL
                 AND (effective_to IS NULL OR effective_to > now())) AS n`,
    );
    if (Number(rows[0]!.n) > 0) {
      throw new Error(
        'Placeholder (fictional) pricing rules are active: refusing to start in production',
      );
    }
  }

  async resolve(ctx: PricingContext, db: Queryable = this.pool): Promise<ApplicableRules> {
    const allowPlaceholder = this.config.appEnv !== 'production';
    const fees = await db.query<FeeRow>(
      `SELECT * FROM app.fee_rules
        WHERE operation_type = $1 AND country = $2 AND currency = $3 AND channel = 'APP'
          AND approved_by IS NOT NULL
          AND effective_from <= now() AND (effective_to IS NULL OR effective_to > now())
          AND min_amount_minor <= $4 AND (max_amount_minor IS NULL OR $4 < max_amount_minor)
          AND ($5 OR NOT placeholder)
        ORDER BY rule_code, version`,
      [
        ctx.operationType,
        ctx.country,
        ctx.currency,
        ctx.principalMinor.toString(),
        allowPlaceholder,
      ],
    );
    if (fees.rows.length !== 1) {
      throw new ApiError('PRICING_NOT_CONFIGURED', 'This operation is not available yet', {
        component: 'FEE',
      });
    }
    const taxes = await db.query<TaxRow>(
      `SELECT * FROM app.tax_rules
        WHERE operation_type = $1 AND jurisdiction = $2 AND currency = $3
          AND approved_by IS NOT NULL
          AND effective_from <= now() AND (effective_to IS NULL OR effective_to > now())
          AND ($4 OR NOT placeholder)
        ORDER BY tax_code, version`,
      [ctx.operationType, ctx.country, ctx.currency, allowPlaceholder],
    );
    // A tax that legally does not apply must still be configured explicitly (for example at 0 %
    // with its legal basis); no tax rule at all means the tax question is not settled.
    const codes = taxes.rows.map((t) => t.tax_code);
    if (taxes.rows.length === 0 || new Set(codes).size !== codes.length) {
      throw new ApiError('PRICING_NOT_CONFIGURED', 'This operation is not available yet', {
        component: 'TAX',
      });
    }
    return { fee: toFeeRule(fees.rows[0]!), taxes: taxes.rows.map(toTaxRule) };
  }
}

interface FeeRow {
  id: string;
  rule_code: string;
  version: number;
  fixed_minor: string;
  rate_bp: number;
  floor_minor: string;
  cap_minor: string | null;
  rounding: Rounding;
  placeholder: boolean;
}

interface TaxRow {
  id: string;
  tax_code: string;
  version: number;
  collector: string;
  base: 'PRINCIPAL' | 'FEE';
  fixed_minor: string;
  rate_bp: number;
  threshold_minor: string;
  cap_minor: string | null;
  rounding: Rounding;
  placeholder: boolean;
}

function toFeeRule(r: FeeRow): FeeRule {
  return {
    id: r.id,
    ruleCode: r.rule_code,
    version: r.version,
    fixedMinor: BigInt(r.fixed_minor),
    rateBp: r.rate_bp,
    floorMinor: BigInt(r.floor_minor),
    capMinor: r.cap_minor === null ? null : BigInt(r.cap_minor),
    rounding: r.rounding,
    placeholder: r.placeholder,
  };
}

function toTaxRule(r: TaxRow): TaxRule {
  return {
    id: r.id,
    taxCode: r.tax_code,
    version: r.version,
    collector: r.collector,
    base: r.base,
    fixedMinor: BigInt(r.fixed_minor),
    rateBp: r.rate_bp,
    thresholdMinor: BigInt(r.threshold_minor),
    capMinor: r.cap_minor === null ? null : BigInt(r.cap_minor),
    rounding: r.rounding,
    placeholder: r.placeholder,
  };
}
