# Data retention matrix — PLACEHOLDER

Spec ch. 21 asks for "une matrice de conservation par type de donnée et juridiction". It is not
decided yet (DEC-17). Until it is, nothing is deleted automatically, and an erasure request never
removes a record that one of these families may require.

The same table is in the code (`services/api/src/privacy/privacy.policy.ts`) and in every personal
data export, so the customer sees the rule that applies to them.

| Family                  | Kept after closure | Basis                                                         | Status    |
| ----------------------- | ------------------ | ------------------------------------------------------------- | --------- |
| Identity verification   | 10 years           | CEMAC regulation, article 50 (spec ch. 21, reference S01)     | From spec |
| Transactions and ledger | 10 years           | CEMAC regulation, article 50: traceability (spec ch. 21, S01) | From spec |
| Security and audit logs | to decide          | DEC-17                                                        | To decide |
| Devices and sessions    | to decide          | DEC-17                                                        | To decide |
| Contact and preferences | to decide          | DEC-17                                                        | To decide |
| Disputes and complaints | to decide          | DEC-17                                                        | To decide |

Jurisdiction: Cameroon only (law 2024/017, reference S04). Other countries come with DEC-20.

To decide with the local counsel and the partner (DEC-17): every "to decide" row, the response
time for a request, the recourse offered to the customer, and the deletion schedule.
