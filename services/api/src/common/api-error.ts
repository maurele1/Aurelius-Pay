/**
 * Stable public error codes. The business codes come from spec ch. 18; the generic ones
 * (VALIDATION_FAILED … INTERNAL_ERROR) were approved with the Phase 2 plan and PRICING_NOT_CONFIGURED
 * with the Phase 3 plan, see docs/decisions.
 */
export const ERROR_STATUS = {
  // Spec ch. 18
  IDENTITY_REQUIRED: 422,
  ACCOUNT_RESTRICTED: 422,
  BENEFICIARY_UNAVAILABLE: 422,
  INSUFFICIENT_FUNDS: 422,
  LIMIT_EXCEEDED: 422,
  QUOTE_EXPIRED: 422,
  QUOTE_CHANGED: 409,
  PIN_INVALID: 422,
  PIN_RATE_LIMITED: 429,
  AUTHORIZATION_REQUIRED: 401,
  ADDITIONAL_VERIFICATION_REQUIRED: 403,
  REVIEW_PENDING: 202,
  IDEMPOTENCY_CONFLICT: 409,
  PROVIDER_PENDING: 202,
  PROVIDER_UNKNOWN: 202,
  AGENT_UNAVAILABLE: 422,
  CASH_DELIVERY_UNCERTAIN: 409,
  // Approved with the Phase 3 plan: a fee or tax rule is missing (never silently zero).
  PRICING_NOT_CONFIGURED: 422,
  // Generic
  VALIDATION_FAILED: 400,
  AUTHENTICATION_REQUIRED: 401,
  PERMISSION_DENIED: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export class ApiError extends Error {
  readonly status: number;

  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = ERROR_STATUS[code];
  }
}
