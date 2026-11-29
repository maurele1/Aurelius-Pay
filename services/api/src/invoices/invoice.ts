/** Invoice row and the pure rules on it, shared by the invoices and payments modules. */
export interface InvoiceRow {
  id: string;
  issuer_organization_id: string;
  kind: 'BILL' | 'SALE';
  biller_id: string | null;
  location_id: string | null;
  till_id: string | null;
  reference: string;
  category: string;
  public_label: string;
  private_details: Record<string, string> | null;
  currency: string;
  amount_minor: string;
  paid_minor: string;
  allow_partial: boolean;
  due_date: Date | null;
  expires_at: Date | null;
  status: 'OPEN' | 'PARTIALLY_PAID' | 'PAID' | 'CANCELLED';
  created_at: Date;
}

/** The reference format of invoices (database CHECK): upper case, no spaces. */
export function normalizeReference(raw: string): string | null {
  const ref = raw.replace(/\s+/g, '').toUpperCase();
  return /^[A-Z0-9][A-Z0-9_./-]{2,63}$/.test(ref) ? ref : null;
}

/** Whether a payer can still pay this invoice now (the authorization checks it again, locked). */
export function payable(i: InvoiceRow, now = new Date()): boolean {
  return (
    (i.status === 'OPEN' || i.status === 'PARTIALLY_PAID') &&
    (i.expires_at === null || i.expires_at > now)
  );
}

export function remainingOf(i: Pick<InvoiceRow, 'amount_minor' | 'paid_minor'>): bigint {
  return BigInt(i.amount_minor) - BigInt(i.paid_minor);
}
