/**
 * Data rights and retention (spec ch. 21; ADR-0016).
 *
 * PLACEHOLDER (docs/decisions/README.md, DEC-17): the retention matrix is not decided. Only the
 * 10 years for identification and traceability records comes from the spec (CEMAC regulation,
 * article 50, reference S01); every other period is "TO_DECIDE". Nothing is deleted
 * automatically until the matrix is approved.
 */
export const PRIVACY_POLICY = {
  /** Open rectification or erasure requests per person at a time (anti-flood). */
  maxOpenRequests: 3,
  /** Ledger lines and security events in one export (the export says when it was cut). */
  exportMaxMovements: 5000,
  exportMaxEvents: 500,
} as const;

export interface RetentionRule {
  /** Data family, as in the spec's "matrice de conservation par type de donnée". */
  family: string;
  /** Years after the account is closed, or null while undecided. */
  years_after_closure: number | null;
  basis: string;
  status: 'FROM_SPEC' | 'TO_DECIDE';
}

export const RETENTION_MATRIX: readonly RetentionRule[] = [
  {
    family: 'IDENTITY_VERIFICATION',
    years_after_closure: 10,
    basis: 'CEMAC regulation, article 50 (spec ch. 21, S01)',
    status: 'FROM_SPEC',
  },
  {
    family: 'TRANSACTIONS_AND_LEDGER',
    years_after_closure: 10,
    basis: 'CEMAC regulation, article 50: traceability (spec ch. 21, S01)',
    status: 'FROM_SPEC',
  },
  {
    family: 'SECURITY_AND_AUDIT_LOGS',
    years_after_closure: null,
    basis: 'DEC-17',
    status: 'TO_DECIDE',
  },
  {
    family: 'DEVICES_AND_SESSIONS',
    years_after_closure: null,
    basis: 'DEC-17',
    status: 'TO_DECIDE',
  },
  {
    family: 'CONTACT_AND_PREFERENCES',
    years_after_closure: null,
    basis: 'DEC-17',
    status: 'TO_DECIDE',
  },
  {
    family: 'DISPUTES_AND_COMPLAINTS',
    years_after_closure: null,
    basis: 'DEC-17',
    status: 'TO_DECIDE',
  },
];
