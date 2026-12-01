import { sha256Hex, stableStringify } from '../common/stable-json.js';

export interface QuoteHashInput {
  quoteId: string;
  operationType: string;
  payerAccountId: string;
  payeeAccountId: string;
  currency: string;
  principalMinor: bigint;
  feeMinor: bigint;
  feeRuleId: string;
  taxes: ReadonlyArray<{
    taxRuleId: string;
    taxCode: string;
    version: number;
    amountMinor: bigint;
  }>;
  totalDebitMinor: bigint;
  recipientCreditMinor: bigint;
  expiresAt: Date;
  /** What is paid besides the payee: an invoice or a merchant location (absent for transfers). */
  invoiceId?: string | null;
  merchantLocationId?: string | null;
  /** A refund names the payment it returns (absent for payments). */
  originalOrderId?: string | null;
  /** A payroll line names the approved version it belongs to, by its content hash (ADR-0011). */
  payrollContentHash?: string | null;
  /** A tontine contribution names the due it pays (ADR-0012). */
  contributionId?: string | null;
  /** A payment request names the request it settles (ADR-0019). */
  paymentRequestId?: string | null;
  /** A payment through a proximity session names the session (ADR-0020). */
  proximitySessionId?: string | null;
}

/**
 * Server fingerprint of everything the payer agrees to (spec ch. 6: order, beneficiary, amount,
 * fees, taxes, currency, quote version and expiry). Any change gives another hash, hence a new
 * quote and a new authorization.
 */
export function quoteHash(q: QuoteHashInput): string {
  return sha256Hex(
    stableStringify({
      v: 1,
      quote_id: q.quoteId,
      operation_type: q.operationType,
      payer_account_id: q.payerAccountId,
      payee_account_id: q.payeeAccountId,
      currency: q.currency,
      principal_minor: q.principalMinor,
      fee_minor: q.feeMinor,
      fee_rule_id: q.feeRuleId,
      taxes: q.taxes.map((t) => ({
        tax_rule_id: t.taxRuleId,
        tax_code: t.taxCode,
        version: t.version,
        amount_minor: t.amountMinor,
      })),
      total_debit_minor: q.totalDebitMinor,
      recipient_credit_minor: q.recipientCreditMinor,
      expires_at: q.expiresAt,
      // Only present when set, so the hash of a plain transfer is unchanged.
      ...(q.invoiceId ? { invoice_id: q.invoiceId } : {}),
      ...(q.merchantLocationId ? { merchant_location_id: q.merchantLocationId } : {}),
      ...(q.originalOrderId ? { original_order_id: q.originalOrderId } : {}),
      ...(q.payrollContentHash ? { payroll_content_hash: q.payrollContentHash } : {}),
      ...(q.contributionId ? { contribution_id: q.contributionId } : {}),
      ...(q.paymentRequestId ? { payment_request_id: q.paymentRequestId } : {}),
      ...(q.proximitySessionId ? { proximity_session_id: q.proximitySessionId } : {}),
    }),
  );
}
