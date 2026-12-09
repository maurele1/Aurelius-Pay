-- FICTIONAL pricing for development and tests only (approved by Marc on 2026-11-29, see
-- docs/decisions/README.md). These are NOT real fees or taxes: DEC-08 (fees) and DEC-09 (taxes)
-- are still open. Every row is placeholder = true; the API ignores such rules and refuses to start
-- when APP_ENV=production, and the seed command refuses to run there.
--
-- Idempotent: safe to run several times.

INSERT INTO app.fee_rules (rule_code, version, operation_type, country, currency, channel,
  min_amount_minor, max_amount_minor, fixed_minor, rate_bp, floor_minor, cap_minor, rounding,
  effective_from, placeholder, justification, prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_P2P_FEE', 1, 'INTERNAL_TRANSFER', 'CM', 'XAF', 'APP',
  1, NULL, 0, 100, 50, 5000, 'DOWN',
  '2026-01-01T00:00:00Z', true,
  'PLACEHOLDER (simulation): fictional 1 % fee, floor 50, cap 5 000 XAF. Not a real price (DEC-08).',
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-11-29T00:00:00Z')
ON CONFLICT (rule_code, version) DO NOTHING;

INSERT INTO app.tax_rules (tax_code, version, jurisdiction, operation_type, currency, legal_basis,
  liable_party, collector, base, fixed_minor, rate_bp, threshold_minor, cap_minor, rounding,
  effective_from, placeholder, prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_TAX_ON_FEE', 1, 'CM', 'INTERNAL_TRANSFER', 'XAF',
  'PLACEHOLDER (simulation): fictional 10 % tax on the fee. No legal basis; not a real tax (DEC-09).',
  'PAYER', 'FICTIONAL_COLLECTOR', 'FEE', 0, 1000, 0, NULL, 'DOWN',
  '2026-01-01T00:00:00Z', true,
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-11-29T00:00:00Z')
ON CONFLICT (tax_code, version) DO NOTHING;

-- Phase 5 (approved by Marc on 2026-11-29, decision 1 of the Phase 5 plan): merchant and bill
-- payments use the same FICTIONAL schedule, paid by the payer. DEC-08 and DEC-09 remain open.
INSERT INTO app.fee_rules (rule_code, version, operation_type, country, currency, channel,
  min_amount_minor, max_amount_minor, fixed_minor, rate_bp, floor_minor, cap_minor, rounding,
  effective_from, placeholder, justification, prepared_by, approved_by, approved_at)
VALUES
  ('FICTIONAL_MERCHANT_FEE', 1, 'MERCHANT_PAYMENT', 'CM', 'XAF', 'APP',
   1, NULL, 0, 100, 50, 5000, 'DOWN', '2026-01-01T00:00:00Z', true,
   'PLACEHOLDER (simulation): fictional 1 % fee paid by the payer, floor 50, cap 5 000 XAF. Not a real price (DEC-08).',
   'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-11-29T00:00:00Z'),
  ('FICTIONAL_BILL_FEE', 1, 'BILL_PAYMENT', 'CM', 'XAF', 'APP',
   1, NULL, 0, 100, 50, 5000, 'DOWN', '2026-01-01T00:00:00Z', true,
   'PLACEHOLDER (simulation): fictional 1 % fee paid by the payer, floor 50, cap 5 000 XAF. Not a real price (DEC-08).',
   'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-11-29T00:00:00Z')
ON CONFLICT (rule_code, version) DO NOTHING;

INSERT INTO app.tax_rules (tax_code, version, jurisdiction, operation_type, currency, legal_basis,
  liable_party, collector, base, fixed_minor, rate_bp, threshold_minor, cap_minor, rounding,
  effective_from, placeholder, prepared_by, approved_by, approved_at)
VALUES
  ('FICTIONAL_TAX_ON_MERCHANT_FEE', 1, 'CM', 'MERCHANT_PAYMENT', 'XAF',
   'PLACEHOLDER (simulation): fictional 10 % tax on the fee. No legal basis; not a real tax (DEC-09).',
   'PAYER', 'FICTIONAL_COLLECTOR', 'FEE', 0, 1000, 0, NULL, 'DOWN', '2026-01-01T00:00:00Z', true,
   'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-11-29T00:00:00Z'),
  ('FICTIONAL_TAX_ON_BILL_FEE', 1, 'CM', 'BILL_PAYMENT', 'XAF',
   'PLACEHOLDER (simulation): fictional 10 % tax on the fee. No legal basis; not a real tax (DEC-09).',
   'PAYER', 'FICTIONAL_COLLECTOR', 'FEE', 0, 1000, 0, NULL, 'DOWN', '2026-01-01T00:00:00Z', true,
   'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-11-29T00:00:00Z')
ON CONFLICT (tax_code, version) DO NOTHING;

-- Phase 5 part 3 (approved by Marc on 2026-11-29, decision 2 of the Phase 5 plan): a refund returns
-- the principal only and costs nothing. That is an explicit FICTIONAL rule at 0, never a missing
-- rule read as zero. The original payment's fee and taxes stay collected. DEC-19 remains open.
INSERT INTO app.fee_rules (rule_code, version, operation_type, country, currency, channel,
  min_amount_minor, max_amount_minor, fixed_minor, rate_bp, floor_minor, cap_minor, rounding,
  effective_from, placeholder, justification, prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_REFUND_FEE', 1, 'REFUND', 'CM', 'XAF', 'APP',
  1, NULL, 0, 0, 0, 0, 'DOWN', '2026-01-01T00:00:00Z', true,
  'PLACEHOLDER (simulation): a refund is free and returns the principal only. Not a real rule (DEC-19).',
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-11-29T00:00:00Z')
ON CONFLICT (rule_code, version) DO NOTHING;

INSERT INTO app.tax_rules (tax_code, version, jurisdiction, operation_type, currency, legal_basis,
  liable_party, collector, base, fixed_minor, rate_bp, threshold_minor, cap_minor, rounding,
  effective_from, placeholder, prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_TAX_ON_REFUND_FEE', 1, 'CM', 'REFUND', 'XAF',
  'PLACEHOLDER (simulation): fictional 10 % tax on the refund fee (which is 0). The tax of the original payment is not refunded. No legal basis (DEC-09, DEC-19).',
  'PAYER', 'FICTIONAL_COLLECTOR', 'FEE', 0, 1000, 0, NULL, 'DOWN', '2026-01-01T00:00:00Z', true,
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-11-29T00:00:00Z')
ON CONFLICT (tax_code, version) DO NOTHING;

-- Phase 6 part 1 (approved by Marc on 2026-11-29, decision 3 of the Phase 6 plan): a cash deposit
-- is free for the customer. That is an explicit FICTIONAL rule at 0, never a missing rule read as
-- zero. The agent earns a FICTIONAL commission paid by the platform, posted on its own lines.
-- DEC-08 (fees and agent commissions) and DEC-09 (taxes) remain open.
INSERT INTO app.fee_rules (rule_code, version, operation_type, country, currency, channel,
  min_amount_minor, max_amount_minor, fixed_minor, rate_bp, floor_minor, cap_minor, rounding,
  effective_from, placeholder, justification, prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_CASH_DEPOSIT_FEE', 1, 'CASH_DEPOSIT', 'CM', 'XAF', 'APP',
  1, NULL, 0, 0, 0, 0, 'DOWN', '2026-01-01T00:00:00Z', true,
  'PLACEHOLDER (simulation): a cash deposit is free for the customer. Not a real price (DEC-08).',
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-11-29T00:00:00Z')
ON CONFLICT (rule_code, version) DO NOTHING;

INSERT INTO app.tax_rules (tax_code, version, jurisdiction, operation_type, currency, legal_basis,
  liable_party, collector, base, fixed_minor, rate_bp, threshold_minor, cap_minor, rounding,
  effective_from, placeholder, prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_TAX_ON_CASH_DEPOSIT_FEE', 1, 'CM', 'CASH_DEPOSIT', 'XAF',
  'PLACEHOLDER (simulation): fictional 10 % tax on the deposit fee (which is 0). No legal basis; not a real tax (DEC-09).',
  'PAYER', 'FICTIONAL_COLLECTOR', 'FEE', 0, 1000, 0, NULL, 'DOWN', '2026-01-01T00:00:00Z', true,
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-11-29T00:00:00Z')
ON CONFLICT (tax_code, version) DO NOTHING;

INSERT INTO app.agent_commission_rules (rule_code, version, operation_type, country, currency,
  fixed_minor, rate_bp, cap_minor, rounding, effective_from, placeholder, justification,
  prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_DEPOSIT_COMMISSION', 1, 'CASH_DEPOSIT', 'CM', 'XAF',
  0, 50, 2500, 'DOWN', '2026-01-01T00:00:00Z', true,
  'PLACEHOLDER (simulation): fictional agent commission of 0.5 % of the deposit, cap 2 500 XAF, paid by the platform. Not a real commission (DEC-08).',
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-11-29T00:00:00Z')
ON CONFLICT (rule_code, version) DO NOTHING;

-- Cash withdrawal (Phase 6 decision 3): FICTIONAL 1 % fee paid by the customer, a FICTIONAL 10 % tax
-- on that fee, and a FICTIONAL agent commission. None of these is a real price, tax or commission.
INSERT INTO app.fee_rules (rule_code, version, operation_type, country, currency, channel,
  min_amount_minor, max_amount_minor, fixed_minor, rate_bp, floor_minor, cap_minor, rounding,
  effective_from, placeholder, justification, prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_CASH_WITHDRAWAL_FEE', 1, 'CASH_WITHDRAWAL', 'CM', 'XAF', 'APP',
  1, NULL, 0, 100, 0, NULL, 'DOWN', '2026-01-01T00:00:00Z', true,
  'PLACEHOLDER (simulation): fictional 1 % withdrawal fee paid by the customer. Not a real price (DEC-08).',
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-11-29T00:00:00Z')
ON CONFLICT (rule_code, version) DO NOTHING;

INSERT INTO app.tax_rules (tax_code, version, jurisdiction, operation_type, currency, legal_basis,
  liable_party, collector, base, fixed_minor, rate_bp, threshold_minor, cap_minor, rounding,
  effective_from, placeholder, prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_TAX_ON_CASH_WITHDRAWAL_FEE', 1, 'CM', 'CASH_WITHDRAWAL', 'XAF',
  'PLACEHOLDER (simulation): fictional 10 % tax on the withdrawal fee. No legal basis; not a real tax (DEC-09).',
  'PAYER', 'FICTIONAL_COLLECTOR', 'FEE', 0, 1000, 0, NULL, 'DOWN', '2026-01-01T00:00:00Z', true,
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-11-29T00:00:00Z')
ON CONFLICT (tax_code, version) DO NOTHING;

INSERT INTO app.agent_commission_rules (rule_code, version, operation_type, country, currency,
  fixed_minor, rate_bp, cap_minor, rounding, effective_from, placeholder, justification,
  prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_WITHDRAWAL_COMMISSION', 1, 'CASH_WITHDRAWAL', 'CM', 'XAF',
  0, 50, 2500, 'DOWN', '2026-01-01T00:00:00Z', true,
  'PLACEHOLDER (simulation): fictional agent commission of 0.5 % of the withdrawal, cap 2 500 XAF, paid by the platform. Not a real commission (DEC-08).',
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-11-29T00:00:00Z')
ON CONFLICT (rule_code, version) DO NOTHING;

-- Payroll (Phase 7, approved by Marc on 2026-11-29, decision 4 of the Phase 7 plan): a FICTIONAL
-- fee of 100 XAF per paid line, paid by the employer, and a FICTIONAL 10 % tax on that fee. The
-- employee receives the exact net (TC-D12). None of these is a real price or tax.
INSERT INTO app.fee_rules (rule_code, version, operation_type, country, currency, channel,
  min_amount_minor, max_amount_minor, fixed_minor, rate_bp, floor_minor, cap_minor, rounding,
  effective_from, placeholder, justification, prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_PAYROLL_FEE', 1, 'PAYROLL', 'CM', 'XAF', 'APP',
  1, NULL, 100, 0, 0, NULL, 'DOWN', '2026-01-01T00:00:00Z', true,
  'PLACEHOLDER (simulation): fictional 100 XAF per payroll line, paid by the employer. Not a real price (DEC-08).',
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-11-29T00:00:00Z')
ON CONFLICT (rule_code, version) DO NOTHING;

INSERT INTO app.tax_rules (tax_code, version, jurisdiction, operation_type, currency, legal_basis,
  liable_party, collector, base, fixed_minor, rate_bp, threshold_minor, cap_minor, rounding,
  effective_from, placeholder, prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_TAX_ON_PAYROLL_FEE', 1, 'CM', 'PAYROLL', 'XAF',
  'PLACEHOLDER (simulation): fictional 10 % tax on the payroll fee, paid by the employer. No legal basis; not a real tax (DEC-09).',
  'PAYER', 'FICTIONAL_COLLECTOR', 'FEE', 0, 1000, 0, NULL, 'DOWN', '2026-01-01T00:00:00Z', true,
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-11-29T00:00:00Z')
ON CONFLICT (tax_code, version) DO NOTHING;

-- Phase 7 (approved by Marc on 2026-11-29, decision 4 of the Phase 7 plan): a tontine
-- contribution uses the same FICTIONAL schedule as a transfer, paid by the member. DEC-08 and
-- DEC-09 remain open.
INSERT INTO app.fee_rules (rule_code, version, operation_type, country, currency, channel,
  min_amount_minor, max_amount_minor, fixed_minor, rate_bp, floor_minor, cap_minor, rounding,
  effective_from, placeholder, justification, prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_CONTRIBUTION_FEE', 1, 'GROUP_CONTRIBUTION', 'CM', 'XAF', 'APP',
  1, NULL, 0, 100, 50, 5000, 'DOWN', '2026-01-01T00:00:00Z', true,
  'PLACEHOLDER (simulation): fictional 1 % fee paid by the member, floor 50, cap 5 000 XAF. Not a real price (DEC-08).',
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-11-29T00:00:00Z')
ON CONFLICT (rule_code, version) DO NOTHING;

INSERT INTO app.tax_rules (tax_code, version, jurisdiction, operation_type, currency, legal_basis,
  liable_party, collector, base, fixed_minor, rate_bp, threshold_minor, cap_minor, rounding,
  effective_from, placeholder, prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_TAX_ON_CONTRIBUTION_FEE', 1, 'CM', 'GROUP_CONTRIBUTION', 'XAF',
  'PLACEHOLDER (simulation): fictional 10 % tax on the fee. No legal basis; not a real tax (DEC-09).',
  'PAYER', 'FICTIONAL_COLLECTOR', 'FEE', 0, 1000, 0, NULL, 'DOWN',
  '2026-01-01T00:00:00Z', true,
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-11-29T00:00:00Z')
ON CONFLICT (tax_code, version) DO NOTHING;

-- Diaspora plan step 2 (ADR-0029, 2026-12-08, to be confirmed by Marc): a top-up by MTN MoMo or
-- Orange Money is free for the customer in simulation, like a cash deposit. That is an explicit
-- FICTIONAL rule at 0, never a missing rule read as zero. What the provider charges the platform is
-- a partner cost, outside this rule. DEC-08, DEC-09 and DEC-11 remain open.
INSERT INTO app.fee_rules (rule_code, version, operation_type, country, currency, channel,
  min_amount_minor, max_amount_minor, fixed_minor, rate_bp, floor_minor, cap_minor, rounding,
  effective_from, placeholder, justification, prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_TOPUP_FEE', 1, 'WALLET_TOPUP', 'CM', 'XAF', 'APP',
  1, NULL, 0, 0, 0, 0, 'DOWN', '2026-01-01T00:00:00Z', true,
  'PLACEHOLDER (simulation): a mobile money top-up is free for the customer. Not a real price (DEC-08).',
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-12-08T00:00:00Z')
ON CONFLICT (rule_code, version) DO NOTHING;

INSERT INTO app.tax_rules (tax_code, version, jurisdiction, operation_type, currency, legal_basis,
  liable_party, collector, base, fixed_minor, rate_bp, threshold_minor, cap_minor, rounding,
  effective_from, placeholder, prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_TAX_ON_TOPUP_FEE', 1, 'CM', 'WALLET_TOPUP', 'XAF',
  'PLACEHOLDER (simulation): fictional 10 % tax on the top-up fee (which is 0). No legal basis; not a real tax (DEC-09).',
  'PAYER', 'FICTIONAL_COLLECTOR', 'FEE', 0, 1000, 0, NULL, 'DOWN', '2026-01-01T00:00:00Z', true,
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-12-08T00:00:00Z')
ON CONFLICT (tax_code, version) DO NOTHING;

-- Diaspora plan step 3 (ADR-0030, 2026-12-08, to be confirmed by Marc): a card top-up is free for
-- the customer in simulation. An explicit FICTIONAL rule at 0, never a missing rule read as zero.
-- What the card acquirer charges the platform is a partner cost, outside this rule (DEC-08, DEC-11).
INSERT INTO app.fee_rules (rule_code, version, operation_type, country, currency, channel,
  min_amount_minor, max_amount_minor, fixed_minor, rate_bp, floor_minor, cap_minor, rounding,
  effective_from, placeholder, justification, prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_CARD_TOPUP_FEE', 1, 'CARD_TOPUP', 'CM', 'XAF', 'APP',
  1, NULL, 0, 0, 0, 0, 'DOWN', '2026-01-01T00:00:00Z', true,
  'PLACEHOLDER (simulation): a card top-up is free for the customer. Not a real price (DEC-08).',
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-12-08T00:00:00Z')
ON CONFLICT (rule_code, version) DO NOTHING;

INSERT INTO app.tax_rules (tax_code, version, jurisdiction, operation_type, currency, legal_basis,
  liable_party, collector, base, fixed_minor, rate_bp, threshold_minor, cap_minor, rounding,
  effective_from, placeholder, prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_TAX_ON_CARD_TOPUP_FEE', 1, 'CM', 'CARD_TOPUP', 'XAF',
  'PLACEHOLDER (simulation): fictional 10 % tax on the card top-up fee (which is 0). No legal basis; not a real tax (DEC-09).',
  'PAYER', 'FICTIONAL_COLLECTOR', 'FEE', 0, 1000, 0, NULL, 'DOWN', '2026-01-01T00:00:00Z', true,
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-12-08T00:00:00Z')
ON CONFLICT (tax_code, version) DO NOTHING;

-- Diaspora plan step 4 (ADR-0031, 2026-12-08, to be confirmed by Marc): Aurelius Pay charges no
-- fee on an inbound transfer in simulation; the corridor partner charges the sender its own fee.
-- An explicit FICTIONAL rule at 0, never a missing rule read as zero (DEC-08, DEC-11).
INSERT INTO app.fee_rules (rule_code, version, operation_type, country, currency, channel,
  min_amount_minor, max_amount_minor, fixed_minor, rate_bp, floor_minor, cap_minor, rounding,
  effective_from, placeholder, justification, prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_INBOUND_TRANSFER_FEE', 1, 'INBOUND_TRANSFER', 'CM', 'XAF', 'APP',
  1, NULL, 0, 0, 0, 0, 'DOWN', '2026-01-01T00:00:00Z', true,
  'PLACEHOLDER (simulation): an inbound transfer carries no Aurelius Pay fee. Not a real price (DEC-08).',
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-12-08T00:00:00Z')
ON CONFLICT (rule_code, version) DO NOTHING;

INSERT INTO app.tax_rules (tax_code, version, jurisdiction, operation_type, currency, legal_basis,
  liable_party, collector, base, fixed_minor, rate_bp, threshold_minor, cap_minor, rounding,
  effective_from, placeholder, prepared_by, approved_by, approved_at)
VALUES ('FICTIONAL_TAX_ON_INBOUND_TRANSFER_FEE', 1, 'CM', 'INBOUND_TRANSFER', 'XAF',
  'PLACEHOLDER (simulation): fictional 10 % tax on the inbound transfer fee (which is 0). No legal basis; not a real tax (DEC-09).',
  'PAYER', 'FICTIONAL_COLLECTOR', 'FEE', 0, 1000, 0, NULL, 'DOWN', '2026-01-01T00:00:00Z', true,
  'seed:placeholder-preparer', 'seed:placeholder-approver', '2026-12-08T00:00:00Z')
ON CONFLICT (tax_code, version) DO NOTHING;

