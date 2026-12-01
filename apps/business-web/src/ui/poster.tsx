'use client';

import { useI18n } from '../i18n';
import { QrImage } from './till';

/** Same receive URI as the customer app's AP card (aurelius:pay?v=1&acct=…). */
export function receiveUri(accountNumber: string): string {
  return `aurelius:pay?v=1&acct=${accountNumber}`;
}

/**
 * Encaisser avec le code AP (ADR-0018): the shop's AP code (its account number), the name a payer
 * sees and the receive QR, as a printable poster. Public data only: no balance, no PIN, no secret.
 * Printing has no financial effect; the customer still checks the name and confirms with their PIN.
 */
export function ApCodePoster({
  name,
  accountNumber,
  display,
}: {
  name: string;
  accountNumber: string;
  display: string;
}) {
  const { t } = useI18n();
  return (
    <section className="card" data-testid="ap-poster">
      <h2>{t('poster.title')}</h2>
      <p className="no-print">{t('poster.intro')}</p>
      <div className="poster">
        <div className="poster-brand">{t('poster.brand')}</div>
        <div className="poster-name" data-testid="poster-name">
          {name}
        </div>
        <QrImage uri={receiveUri(accountNumber)} label={t('poster.qrLabel', { name })} />
        <div className="poster-code" data-testid="poster-code">
          {t('poster.code', { code: display })}
        </div>
        <p>{t('poster.howTo')}</p>
      </div>
      <button type="button" className="no-print" onClick={() => window.print()}>
        {t('poster.print')}
      </button>
    </section>
  );
}
