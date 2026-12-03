/**
 * Support cases (spec ch. 23, ADR-0023). Product limits, not regulatory values: they only keep a
 * case readable and stop floods. Response times are not decided (DEC-17).
 */
export const SUPPORT_POLICY = {
  /** Cases not closed at the same time, per person. */
  maxOpenCasesPerCustomer: 5,
  /** Messages the customer writes in one case. */
  maxCustomerMessagesPerCase: 30,
} as const;

export const SUBJECT_KINDS = [
  'PAYMENT',
  'REFUND',
  'CASH_DEPOSIT',
  'CASH_WITHDRAWAL',
  'SALARY',
  'NONE',
] as const;
export type SubjectKind = (typeof SUBJECT_KINDS)[number];

export const TOPICS = ['STATUS', 'RECEIPT', 'AMOUNT', 'ACCOUNT', 'OTHER'] as const;
export type Topic = (typeof TOPICS)[number];
