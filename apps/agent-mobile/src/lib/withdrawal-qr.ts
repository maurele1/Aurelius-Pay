/**
 * The customer's withdrawal QR (ADR-0009): `aurelius-wd:v1:<operation id>:<8-digit code>`. It is
 * the code the customer would read aloud, nothing more: the server still checks it at this
 * operator's own till, and a wrong code counts as an attempt.
 */
const PATTERN =
  /^aurelius-wd:v1:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(\d{8})$/;

export function parseWithdrawalQr(data: string): { operationId: string; code: string } | null {
  const m = PATTERN.exec(data.trim());
  return m ? { operationId: m[1]!, code: m[2]! } : null;
}

/** What the operator typed → 8 digits, or null. Spaces and dashes are ignored. */
export function normalizeWithdrawalCode(text: string): string | null {
  const clean = text.replace(/[\s\u202f\u00a0-]/g, '');
  return /^\d{8}$/.test(clean) ? clean : null;
}
