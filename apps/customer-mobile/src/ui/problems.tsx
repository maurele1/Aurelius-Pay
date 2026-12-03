import { Body, Button, Heading, Notice } from '@aurelius/ui/src/components';
import { useTranslation } from 'react-i18next';
import type { Dispute, PaymentDisputeCategory, Receipt } from '../api/client';

/** The problems a customer can report about a payment, by the kind of payment (ADR-0022). */
export function problemsFor(r: Receipt): PaymentDisputeCategory[] {
  const out: PaymentDisputeCategory[] = ['DUPLICATE_PAYMENT', 'WRONG_BENEFICIARY'];
  if (BigInt(r.fee_minor) + BigInt(r.tax_total_minor) > 0n) out.push('UNEXPECTED_FEES');
  if (r.operation_type === 'BILL_PAYMENT') out.push('BILL_NOT_RECONCILED');
  if (r.operation_type === 'MERCHANT_PAYMENT' || r.operation_type === 'BILL_PAYMENT') {
    out.push('SERVICE_NOT_PROVIDED');
  }
  out.push('ACCOUNT_COMPROMISED');
  return out;
}

/** A case just opened: its reference, the real follow-up, and the protection taken. */
export function Opened({ d, onHome }: { d: Dispute; onHome: () => void }) {
  const { t } = useTranslation();
  return (
    <>
      <Heading testID="problem-opened">{t('problem.opened', { reference: d.reference })}</Heading>
      <Body>{t('problem.followUp')}</Body>
      {d.account_restricted ? <Notice tone="error">{t('problem.restricted')}</Notice> : null}
      <Notice>{t('problem.noAutomaticRefund')}</Notice>
      <Button label={t('status.home')} onPress={onHome} variant="secondary" />
    </>
  );
}
