'use client';

import { useState } from 'react';
import type { RevenueReport } from '../../src/api/client';
import { useI18n } from '../../src/i18n';
import { useServices } from '../../src/services';
import { Field, Page, useSignedIn } from '../../src/ui/components';
import { useAmountText } from '../../src/ui/cases';
import { StateView } from '../../src/ui/state';
import { useResource } from '../../src/ui/use-resource';
import { ACCOUNTING_TIME_ZONE } from '../../src/time-zone';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Today in the accounting time zone, and the first day of its month: the default period. */
function thisMonth() {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: ACCOUNTING_TIME_ZONE }).format(
    new Date(),
  );
  return { from: `${today.slice(0, 8)}01`, to: today };
}

/**
 * Revenue for a period (spec ch. 23, TC-E09; ADR-0017). Fees are the only revenue; taxes
 * collected and customer funds are shown apart, because they belong to the tax authority and to
 * the customers. FINANCE and AUDITOR; the server checks the role and records each view.
 */
export default function RevenuePage() {
  const { t } = useI18n();
  const { api } = useServices();
  const signedIn = useSignedIn();
  const [draft, setDraft] = useState(thisMonth);
  const [period, setPeriod] = useState(thisMonth);
  const { res, reload } = useResource(
    () => api.revenue(period.from, period.to),
    [api, period.from, period.to],
  );
  if (!signedIn) return null;
  const ready = DAY.test(draft.from) && DAY.test(draft.to) && draft.from <= draft.to;

  return (
    <Page title={t('revenue.title')} nav>
      <p className="notice info">{t('revenue.help')}</p>
      <section className="card" data-testid="revenue-period">
        <Field
          label={t('revenue.from')}
          name="from"
          value={draft.from}
          onChange={(from) => setDraft((d) => ({ ...d, from }))}
        />
        <Field
          label={t('revenue.to')}
          name="to"
          value={draft.to}
          onChange={(to) => setDraft((d) => ({ ...d, to }))}
        />
        <button
          type="button"
          data-testid="show-revenue"
          disabled={!ready}
          onClick={() => setPeriod(draft)}
        >
          {t('revenue.show')}
        </button>
      </section>
      <StateView res={res} onRetry={reload}>
        {(d) => (
          <>
            {d.simulation ? <p className="notice info">{t('revenue.simulation')}</p> : null}
            {d.currencies.length === 0 ? (
              <p>{t('revenue.empty')}</p>
            ) : (
              d.currencies.map((c) => <CurrencyReport key={c.currency} c={c} />)
            )}
          </>
        )}
      </StateView>
    </Page>
  );
}

function CurrencyReport({ c }: { c: RevenueReport['currencies'][number] }) {
  const { t } = useI18n();
  const amount = useAmountText();
  const money = (minor: string) => amount(minor, c.currency);
  const row = (key: string, minor: string, strong = false) => (
    <tr data-testid={`revenue-${key}`}>
      <th scope="row">{t(`revenue.lines.${key}`)}</th>
      <td>{strong ? <strong>{money(minor)}</strong> : money(minor)}</td>
    </tr>
  );
  return (
    <section className="card" data-testid={`revenue-${c.currency}`}>
      <h2>{c.currency}</h2>
      <h3>{t('revenue.result')}</h3>
      <div className="table">
        <table>
          <tbody>
            {row('gross', c.gross_revenue_minor)}
            {c.revenue_by_source.map((s) => (
              <tr key={s.code}>
                <td>
                  <code>{s.code}</code>
                </td>
                <td>{money(s.amount_minor)}</td>
              </tr>
            ))}
            {row('commissions', c.agent_commissions_minor)}
            {row('losses', c.losses_minor)}
            <tr data-testid="revenue-variable">
              <th scope="row">{t('revenue.lines.variable')}</th>
              <td>{t('revenue.notTracked')}</td>
            </tr>
            {row('net', c.net_revenue_minor, true)}
          </tbody>
        </table>
      </div>

      <h3>{t('revenue.volumes')}</h3>
      {c.volumes.length === 0 ? (
        <p>{t('revenue.noVolumes')}</p>
      ) : (
        <div className="table">
          <table>
            <thead>
              <tr>
                <th>{t('revenue.kind')}</th>
                <th>{t('revenue.count')}</th>
                <th>{t('revenue.amount')}</th>
              </tr>
            </thead>
            <tbody>
              {c.volumes.map((v) => (
                <tr key={v.kind} data-testid={`volume-${v.kind}`}>
                  <td>
                    <code>{v.kind}</code>
                  </td>
                  <td>{v.count}</td>
                  <td>{money(v.amount_minor)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h3>{t('revenue.apart')}</h3>
      <p>{t('revenue.apartHelp')}</p>
      <div className="table">
        <table>
          <tbody>
            {row('taxesCollected', c.taxes_collected_minor)}
            {row('taxesRemitted', c.taxes_remitted_minor)}
            {row('customers', c.customer_funds_minor.customers)}
            {row('businesses', c.customer_funds_minor.businesses)}
            {row('agents', c.customer_funds_minor.agents)}
            {row('groups', c.customer_funds_minor.groups)}
          </tbody>
        </table>
      </div>
    </section>
  );
}
