# ADR-0023 — Support cases from any operation

- Status: accepted (plan approved by Marc, 2026-12-03, PR C of the gap list)
- Source: spec ch. 21 (data minimization), 23 "Assistance client"; ADR-0014

## Decisions

1. **A case is about one operation, or none.** `app.support_cases` names a subject from the
   customer's activity: `PAYMENT` (sent, or received once completed), `REFUND`, `CASH_DEPOSIT`,
   `CASH_WITHDRAWAL`, `SALARY`, or `NONE` for a general question. The database checks the
   operation is the customer's own (`app.support_subject_is_own`); otherwise the API answers 404.
   A topic (`STATUS`, `RECEIPT`, `AMOUNT`, `ACCOUNT`, `OTHER`) helps support sort the queue.
2. **No money moves.** A support case never refunds, credits or changes an operation. A claim for
   money is a dispute (ADR-0009, ADR-0022).
3. **Messages are append-only.** `app.support_messages`: the customer writes in their own case,
   staff with the SUPPORT role (never on their own customer account) answer. A closed case takes
   no message. What a case is about never changes.
4. **The support queue.** A new case type `SUPPORT` in the operations queues: `TAKE`, `REPLY` (the
   note is the answer the customer reads, stored as a message), `CLOSE`. Taking and closing are
   checked by the database (a recorded decision must exist). Readers: SUPPORT and AUDITOR.
5. **Targeted access.** Opening a case shows the messages and the one operation it is about
   (type, status, amounts, dates, receipt number), the customer's name and account number, and
   nothing else of their activity. Each opening is written in the staff access log with the case.
   The customer sees answers from "Support", never the staff member's name. Support never needs
   the PIN, a code or to sign in as the customer; the app says so in every case.
6. **Limits (product, placeholder).** 5 cases not closed per person, 30 customer messages per case
   (`support.policy.ts`). Response times are not decided (DEC-17): `NOT_CONFIGURED`.
7. **Not yet.** Attachments (a document asked by support through a secure channel) and email as a
   channel: no file storage or email provider is chosen (DEC-11, DEC-16).

## Consequences

- Customer app: "Ask support about this" on a receipt and on a withdrawal, "My questions to
  support" in the account screen, a case screen with the conversation.
- Operations portal: the "Support questions" queue, in French and English.
- Tests: `tests/e2e/src/support-cases.spec.ts`, `apps/customer-mobile/src/test/support.test.tsx`.
