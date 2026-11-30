/**
 * PLACEHOLDER security policy values (simulation stage). Each one is logged in
 * docs/decisions/README.md and must be confirmed by the security team before go-live.
 */
export const ACCESS_POLICY = {
  /** DEC-06 */
  accessTokenTtlSeconds: 10 * 60,
  /** DEC-06 */
  refreshTokenTtlSeconds: 30 * 24 * 3600,
  /** DEC-06: sensitive actions (add passkey, change PIN, new backup codes) need a passkey check this recent. */
  recentAuthSeconds: 5 * 60,
  registrationTokenTtlSeconds: 24 * 3600,
  recoveryTokenTtlSeconds: 15 * 60,
  webauthnChallengeTtlSeconds: 5 * 60,
  /** DEC-02: escalating delay after the 5th consecutive failure; blocked at the 10th. */
  pinFailuresBeforeDelay: 5,
  pinDelaysSeconds: [60, 5 * 60, 15 * 60, 3600, 3600] as readonly number[],
  pinFailuresBeforeBlock: 10,
  /** ch. 6: argon2id parameters, to be evaluated by the security team. */
  argon2: { memoryCost: 64 * 1024, timeCost: 3, parallelism: 1 },
  backupCodeCount: 10,
  /** DEC-06: a device-link code (Business portal) is valid this long, then its token this long. */
  deviceLinkCodeTtlSeconds: 5 * 60,
  deviceLinkTokenTtlSeconds: 5 * 60,
  /** Failed recovery attempts per account number per hour before RATE_LIMITED. */
  recoveryAttemptsPerHour: 10,
  /** Identity-review recovery cases that may be opened per account number per day (Phase 9). */
  recoveryReviewsPerDay: 3,
  /**
   * Operations portal (Phase 8 plan, decision 5): a staff session ends after 15 minutes without
   * activity (its refresh token lives that long) and 8 hours after the passkey login at most.
   */
  operationsIdleSeconds: 15 * 60,
  operationsMaxSessionSeconds: 8 * 3600,
  /** A staff member's enrollment code (handed over by the approver) is valid this long. */
  operationsEnrollmentCodeTtlSeconds: 24 * 3600,
} as const;

/** Seconds of lock after `failures` consecutive failures, or 'BLOCKED', or 0. */
export function pinLockAfter(failures: number): number | 'BLOCKED' {
  if (failures >= ACCESS_POLICY.pinFailuresBeforeBlock) return 'BLOCKED';
  if (failures < ACCESS_POLICY.pinFailuresBeforeDelay) return 0;
  const delays = ACCESS_POLICY.pinDelaysSeconds;
  return delays[Math.min(failures - ACCESS_POLICY.pinFailuresBeforeDelay, delays.length - 1)]!;
}
