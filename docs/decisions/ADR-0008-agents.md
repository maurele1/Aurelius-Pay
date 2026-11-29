# ADR-0008 — Agents, liquidity, tills and cash deposits

- Status: accepted (Phase 6 plan approved by Marc, 2026-11-29: decisions 1 to 7)
- Spec: ch. 4 (agent operator and supervisor), 11 (agent network), 15 (example B), 16, 17
  (AgentPoint, AgentTill, CashOperation, LiquidityRequest), 18 (Agents and Liquidité routes,
  `AGENT_UNAVAILABLE`), 25 (TC-C01, C06, C07, C08, C10, F05)
- Scope: Phase 6 part 1 of 3. Withdrawals, uncertain delivery and disputes come in part 2, the
  agent app in part 3.

## Decisions

1. **An agent is a verified organization (decision 1).** The owner asks for the agent licence from
   the Business portal. A SIMULATED connector grants it (no regulated partner yet; it refuses
   production), and the API opens the agent's electronic float: one `AGENT_LIABILITY` ledger account
   per agent, never a payment account, so nobody can pay into it. Agent points are the
   organization's locations offering the `CASH` service; creating one needs an active licence.
   Members keep their business roles: OWNER is the agent owner, MANAGER the supervisor (liquidity,
   reviews), CASHIER the operator of one point. Operators never see the float.
2. **AGENT sessions (decision 4).** A third session audience. A login from the agent app's origin
   opens an AGENT session, and cash routes open with that audience only: a customer session or a
   portal session gets 403. The customer app creates a device link with `audience: AGENT`; the
   registered passkey must come from an agent-app origin. Outside production the agent app uses a
   simulated passkey (`aurelius-sim://agent-mobile`), refused in production like the customer app's.
   An origin belongs to one audience only (the configuration refuses overlaps).
3. **Two reserves (spec ch. 11).** The float (electronic, in the ledger) and the cash in the till
   (declared, outside the ledger) are kept apart. A till is one cash session of one operator at one
   point, with an opening count. The server computes the cash the till should hold (opening count
   plus cash received for deposits). Interim and closing counts record the variance. A count is a
   declaration, never a bank proof, and posts nothing. A variance above 5 000 XAF (placeholder) is
   reviewed by another owner or supervisor, never the counter (CHECK in the database).
4. **Liquidity is credited only on a verified settlement (decision 2, TC-C06).** A liquidity
   request returns a transfer reference (`LQ-…`) for the agent's bank transfer. The request alone
   credits nothing. The SIMULATED bank posts a notice signed with HMAC-SHA256 under
   `SIMULATED_BANK_KEY` (refused in production). Every notice is kept. Only a request awaiting
   settlement with the exact amount and currency is credited, once: the posting debits
   `PROTECTED_BANK_ASSET:SIMULATED_BANK` and credits the float. A resent notice gets the same answer.
   Above 1 000 000 XAF (placeholder) a second owner or supervisor approves first; money arriving
   before that approval is kept as `MISMATCH` and not credited (reconciliation by operations, Phase 8).
5. **Deposits (spec ch. 11 "Dépôt d'espèces", example B).** At the operator's own open till:
   the customer's account number, then a quote with the verified short name and masked number, fees
   and taxes, the cash to receive and the commission. The operator counts the cash, then confirms
   with its own PIN (never the customer's: TC-C07, TC-C10) and the agent app's passkey, over a
   single-use challenge bound to the quote hash. In one transaction: the point, then the till are
   locked, the rights, the point, the till, the rules and the limits are checked again, then one
   ledger transaction debits the float by the cash received and credits the customer. The float can
   never go below zero, so there is no credit without float (TC-C01), even with concurrent deposits.
   The database refuses a quote outside an open till of its operator, a second deposit from one
   quote, and any change of a completed deposit.
6. **Fees and commission (decision 3).** A deposit is free for the customer: explicit FICTIONAL
   rules at 0 (`FICTIONAL_CASH_DEPOSIT_FEE`, `FICTIONAL_TAX_ON_CASH_DEPOSIT_FEE`), never a missing
   rule read as zero. The agent earns a FICTIONAL commission of 0.5 % (cap 2 500 XAF) from a
   versioned, approved rule table (`app.agent_commission_rules`). It is paid by the platform on its
   own ledger transaction (`AGENT_COMMISSION_EXPENSE` debited, float credited). DEC-08 stays open.
7. **Limits (decision 6).** Placeholders per operation, per point and day, per till and per operator
   and day, checked at the quote and again under lock at posting (`LIMIT_EXCEEDED`, details.limit).
   Deposits of a point serialize on the point's row; deposits of an operator on its one open till.
8. **Network loss (TC-C08).** The same Idempotency-Key replays the same deposit; a burnt proof or a
   new PIN for a used quote is refused; GET `/cash-operations/{id}` shows the same order to the
   operator and the receipt to the customer.
9. **Revoked agent phone (TC-F05).** Revoking the agent phone's passkey from the customer app
   revokes its sessions: new operations are refused at once. A suspended point or agent answers
   `AGENT_UNAVAILABLE` before any financial step.
10. **No new error codes.** Reasons go in `details` (`AGENT_FLOAT`, `SECOND_APPROVER_REQUIRED`,
    limit names). A new AP014 database error class covers the agent guards.

## Consequences

- The customer app shows a deposit in its activity (`kind: CASH_DEPOSIT`, the agent and the point)
  and can open its receipt.
- `cash_operations.status` already lists every state of spec ch. 11; withdrawals (part 2) use them.
- The customer's KYC limits on incoming money are not configured yet (DEC-07): a deposit is limited
  by the agent limits only.
