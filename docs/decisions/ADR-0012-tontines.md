# ADR-0012 — Rotating tontines (DIRECT mode)

- Status: accepted (Phase 7 plan approved by Marc, 2026-11-29: decisions 4, 6, 7 and 8)
- Spec: ch. 10 ("Configuration du groupe", "Cotisation", "Conservation et distribution des
  fonds"), 13, 17 (Group, GroupMembership, ContributionSchedule, Distribution), 18 (`POST /groups`,
  `/invitations`, `/rule-versions`, `/consents`, `GET /groups/{id}/schedules`,
  `POST /contribution-quotes`, `/distribution-proposals`, `/approvals`), 25 (TC-D08, D09, D10),
  27 (DEC-12)
- Scope: Phase 7 part 3 of 4 (API). The customer app screens come in part 4.

## Decisions

1. **Rotating tontine with fixed contributions only, DIRECT mode (decision 6).** DEC-12 is open, so
   no collective wallet exists: each member pays the beneficiary of the round directly, and the
   group only tracks who paid. Auctions, credit or returns are out of scope (spec ch. 10). A group
   is `FORMING`, then `ACTIVE` once its first rules are accepted, then `COMPLETED` when its last
   round is fully paid.
2. **Members.** Any customer with an active account creates a group and is its first
   responsible. A responsible invites by AURELIUS number before the cycle starts (at most 50
   members and 2 responsibles, placeholders); an unusable number always gets the same
   `BENEFICIARY_UNAVAILABLE`, and invitations are rate limited. The invited person joins with one
   of their own active accounts (they pay from it and receive on it) or declines. Nobody joins
   after the cycle has started; members leaving mid-cycle are governed by the exit terms text,
   not by the app, in this version.
3. **Rules are versioned and accepted by every member (decision 7).** A responsible proposes a
   version (amount, weekly or monthly, start date, exit terms, order of the rounds). Each member
   accepts the exact version they saw (number and `rules_hash`, else `QUOTE_CHANGED`); the
   proposal counts as the proposer's acceptance. A version becomes active only when every active
   member accepted it, which covers "a second responsible, or all members when there is one" and
   means no change is ever silent. The first active version starts the cycle: one round per
   member in the agreed order, one contribution per other member and round (the beneficiary does
   not pay themselves). During a cycle only the amount and the exit terms may change
   (`RULE_FIXED_DURING_CYCLE` otherwise), and only for rounds not yet open. The database never
   lets a rule version change; consents are append-only.
4. **A contribution is a payment order of the member themselves (TC-D09).**
   `POST /contribution-quotes` prices the caller's own contribution (anyone else's is 404) with
   operation type `GROUP_CONTRIBUTION` (FICTIONAL pricing of a transfer, paid by the member,
   decision 4), to the round's current beneficiary. The member then uses the usual
   `POST /payment-orders`, PIN and passkey (ADR-0003), with limits and risk checks. The database
   refuses an order for a contribution unless it is the member's own, from the account they
   joined with.
5. **Counted once, even after a network cut.** At authorization the contribution is locked after
   the order and before the accounts, and refused (`CONFLICT`, `details.reason`) if it is already
   paid or being paid (`ALREADY_PAID`), not open yet (`NOT_OPEN_YET`), or no longer for this
   beneficiary or amount (`RULES_CHANGED`). When the order completes, a trigger marks the
   contribution `PAID` in the same transaction as the ledger posting, after checking it again,
   then completes the round and the group. A unique index allows one completed order per
   contribution. Only that trigger path marks a contribution paid.
6. **Changing a beneficiary is a proposal (TC-D10).** A responsible proposes to swap the
   beneficiaries of two rounds nobody has paid into. The two members concerned and a second
   responsible (every member when the group has one) must approve; one rejection ends it. The
   last approval swaps the beneficiaries and moves the unpaid contributions accordingly. A quote
   prepared before the swap is refused at authorization (`RULES_CHANGED`), so money never goes to
   the old beneficiary. The database refuses to change the beneficiary or amount of a round
   already paid into.
7. **Calls, reminders and lateness, never a debit (TC-D08).** The worker runs
   `app.run_group_schedules`: a notification when a round opens, a reminder 2 days before its due
   date, and `LATE` (visible to the group) the day after it, each sent once. A late member can
   still pay; nobody pays for them and the app promises no return (spec ch. 10). Dates are
   business dates in Africa/Douala.
8. **What a member sees (decision 8).** The rules, the calendar, the order of the rounds, each
   member's short name and, per round, who paid, is due or is late, and the amount collected.
   Never a balance, an account number or another operation of a member. Only the caller's own
   contribution carries an id. An invited person sees the group, its responsibles and the rules.

## Consequences

- `payment_quotes` and `payment_orders` gain `contribution_id`; `beneficiary_lookups` gains the
  source `GROUP_CONTRIBUTION` (the beneficiary shown is the round's, not a typed number, and does
  not count against the lookup cap).
- Placeholders logged in `README.md`: 50 members, 2 responsibles, weekly or monthly, reminder 2
  days before, LATE the day after, 30 invitations per hour, start within a year, FICTIONAL
  contribution pricing.
