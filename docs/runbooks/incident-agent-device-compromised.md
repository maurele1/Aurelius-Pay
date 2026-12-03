# Incident — an agent device is compromised (spec ch. 11, 16, 23)

An agent's phone is lost, stolen, or used by someone else; or an operator's passkey or session is
suspected to be in the wrong hands.

## Detection

- The agent or the agent business reports it (assistance, phone, in person).
- Unusual cash activity on a point: deposits or withdrawals at odd hours, many delivery starts,
  till counts that do not match (`agent-till-counts` reviews), customer disputes on the point.
- Refresh-token reuse: the API revokes the whole session family by itself (`REFRESH_TOKEN_REUSE`).

## Owner

Operations (agent network) with the fraud team. Finance joins when a till or the float is short.

## Immediate protection

1. The holder (or another manager of the agent business) revokes the device in the agent app
   (`DELETE /v1/devices/:id`). This ends its sessions and its passkey at once.
2. If no manager can do it, operations suspends the operator's access through the agent business
   and, if needed, has the agent profile suspended (licence status `SUSPENDED`): the point then
   accepts no new cash operation.
3. Cash operations already in progress are not forced through and not cancelled by hand:
   a delivery left in progress becomes `DISPUTED` with a case, and the customer's funds stay
   reserved until the case is decided (ADR-0009). No withdrawal code is re-issued.
4. If several points are hit, stop new cash debits on the circuit ([emergency stop](emergency-stop.md), circuit
   `CASH_DEPOSIT` or `CASH_WITHDRAWAL`).

## Evidence

Device id and revocation time, sessions and their revocation reason, cash operations of the point
in the window (accept, delivery start, delivery confirm), till counts, liquidity requests, and
disputes about the point. The staff access log shows who looked at what.

## Communication

The agent business and the operator. Customers with an operation in the window, through their
case. Regulatory notifications are assessed by the authorised persons; no deadline is set here.

## Recovery

The operator enrols a new device with a new passkey. A till is reopened only after a count
reviewed by a second person. Customer cases are decided by operations, never by the agent
concerned; any credit is a two-person `DISPUTE_CREDIT` request.

## Final verification

- The revoked device cannot refresh a session (expect `401`).
- Till count, float and ledger agree for the point; the next ledger check passes.
- Every customer case opened for the window is decided.
- Post-incident review: cause, corrective actions, verification.
