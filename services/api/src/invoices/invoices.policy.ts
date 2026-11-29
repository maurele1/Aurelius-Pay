/**
 * PLACEHOLDER invoice and payment-request values (simulation stage). Each one is logged in
 * docs/decisions/README.md and must be replaced by an approved value before go-live.
 */
export const INVOICES_POLICY = {
  /** Anti-enumeration: invoice reference lookups per user per hour (references can be guessed). */
  invoiceLookupsPerHour: 30,
  /** A payment request made at a till, and its signed link, expire after this by default… */
  saleDefaultTtlSeconds: 15 * 60,
  /** …and never later than this. */
  saleMaxTtlSeconds: 7 * 24 * 3600,
} as const;
