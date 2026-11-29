import { RISK_POLICY } from './payments.policy.js';

/** Spec ch. 16 outcomes: Autoriser, Renforcer, Examiner, Refuser. */
export type RiskOutcome = 'ALLOW' | 'STEP_UP' | 'REVIEW' | 'DENY';

export interface RiskSignals {
  totalDebitMinor: bigint;
  availableMinor: bigint;
  payerActive: boolean;
  firstPaymentToPayee: boolean;
  recentSecurityChange: boolean;
  /** Completed debits of the payer account in the last hour / 24 hours, this one excluded. */
  debits1hMinor: bigint;
  debits24hMinor: bigint;
  /** The session's passkey login is recent enough to satisfy a step-up. */
  recentPasskeyLogin: boolean;
}

export interface RiskDecision {
  outcome: RiskOutcome;
  reasons: string[];
  policyVersion: string;
}

const RANK: Record<RiskOutcome, number> = { ALLOW: 0, STEP_UP: 1, REVIEW: 2, DENY: 3 };

/** Simple ordered rule list; the strongest outcome wins. Reasons are for staff, never clients. */
export function evaluateRisk(s: RiskSignals, policy = RISK_POLICY): RiskDecision {
  const hits: Array<[RiskOutcome, string]> = [];
  if (!s.payerActive) hits.push(['DENY', 'PAYER_NOT_ACTIVE']);

  const remaining = s.availableMinor - s.totalDebitMinor;
  if (
    s.totalDebitMinor >= policy.nearDrainMinTotalMinor &&
    remaining * 10_000n < s.availableMinor * BigInt(policy.nearDrainRemainingBp)
  ) {
    hits.push(['STEP_UP', 'NEAR_DRAIN']);
  }
  if (s.firstPaymentToPayee && s.totalDebitMinor >= policy.newBeneficiaryStepUpMinor) {
    hits.push(['STEP_UP', 'NEW_BENEFICIARY_LARGE_AMOUNT']);
  }
  if (s.recentSecurityChange && s.totalDebitMinor >= policy.recentSecurityChangeReviewMinor) {
    hits.push(['REVIEW', 'RECENT_SECURITY_CHANGE']);
  }
  if (s.debits1hMinor + s.totalDebitMinor > policy.velocity1hReviewMinor) {
    hits.push(['REVIEW', 'VELOCITY_1H']);
  }
  if (s.debits24hMinor + s.totalDebitMinor > policy.velocity24hReviewMinor) {
    hits.push(['REVIEW', 'VELOCITY_24H']);
  }

  let outcome: RiskOutcome = 'ALLOW';
  for (const [o] of hits) if (RANK[o] > RANK[outcome]) outcome = o;
  const reasons = hits.map(([, r]) => r);
  if (outcome === 'STEP_UP' && s.recentPasskeyLogin) {
    outcome = 'ALLOW';
    reasons.push('STEP_UP_SATISFIED');
  }
  return { outcome, reasons, policyVersion: policy.version };
}
