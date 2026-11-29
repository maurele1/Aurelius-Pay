/**
 * PLACEHOLDER tontine values (simulation stage, Phase 7 plan approved by Marc on 2026-11-29). Each
 * one is logged in docs/decisions/README.md and must be replaced by an approved value before
 * go-live.
 */
export const GROUPS_POLICY = {
  /** At most this many members (active or invited) per group. */
  maxMembers: 50,
  /** A group has its creator as responsible, and at most one more. */
  maxResponsibles: 2,
  /** Only these frequencies in this version (spec ch. 10: rotating, fixed contributions). */
  frequencies: ['WEEKLY', 'MONTHLY'] as const,
  /** Reminder of a contribution this many days before its due date; LATE the day after it. */
  reminderDays: 2,
  /** At most this many invitations sent per user and hour (each shows a member's short name). */
  invitationsPerHour: 30,
  /** The first round starts at the latest this many days after the rules are proposed. */
  maxStartDays: 365,
} as const;

export type Frequency = (typeof GROUPS_POLICY.frequencies)[number];
