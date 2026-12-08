'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { OpsDashboard } from '../../src/api/client';
import { useI18n } from '../../src/i18n';
import { useServices } from '../../src/services';
import { Field, Page, useSignedIn } from '../../src/ui/components';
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
 * The business and security dashboard (spec ch. 24, ADR-0025). Counts, rates and durations for a
 * period; no person appears. FINANCE, FRAUD, COMPLIANCE and AUDITOR; the server checks the role
 * and records each view.
 */
export default function DashboardPage() {
  const { t } = useI18n();
  const { api } = useServices();
  const signedIn = useSignedIn();
  const [draft, setDraft] = useState(thisMonth);
  const [period, setPeriod] = useState(thisMonth);
  const { res, reload } = useResource(
    () => api.dashboard(period.from, period.to),
    [api, period.from, period.to],
  );
  if (!signedIn) return null;
  const ready = DAY.test(draft.from) && DAY.test(draft.to) && draft.from <= draft.to;

  return (
    <Page title={t('dashboard.title')} nav>
      <p className="notice info">{t('dashboard.help')}</p>
      <section className="card" data-testid="dashboard-period">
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
          data-testid="show-dashboard"
          disabled={!ready}
          onClick={() => setPeriod(draft)}
        >
          {t('revenue.show')}
        </button>
      </section>
      <StateView res={res} onRetry={reload}>
        {(d) => (
          <>
            {d.simulation ? <p className="notice info">{t('dashboard.simulation')}</p> : null}
            <Business d={d} />
            <Security d={d} />
          </>
        )}
      </StateView>
    </Page>
  );
}

function usePercent() {
  const { t, lang } = useI18n();
  return (bp: number | null) =>
    bp === null
      ? t('dashboard.na')
      : `${(bp / 100).toLocaleString(lang === 'fr' ? 'fr-CM' : 'en-GB', { maximumFractionDigits: 1 })} %`;
}

function Business({ d }: { d: OpsDashboard }) {
  const { t } = useI18n();
  const percent = usePercent();
  const b = d.business;
  const seconds = (v: number | null) =>
    v === null ? t('dashboard.na') : t('dashboard.seconds', { value: v });
  const line = (key: string, value: string | number) => (
    <tr data-testid={`dashboard-${key}`}>
      <th scope="row">{t(`dashboard.${key}`)}</th>
      <td>{value}</td>
    </tr>
  );
  return (
    <section className="card" data-testid="dashboard-business">
      <h2>{t('dashboard.business')}</h2>
      <h3>{t('dashboard.people')}</h3>
      <div className="table">
        <table>
          <tbody>
            {line('personsCreated', b.persons_created)}
            {line('accountsCreated', b.accounts_created)}
            {line('verifiedAccounts', b.verified_accounts)}
            {line('activeUsers', b.active_users)}
            {line('repeatUsers', b.repeat_users)}
            {line('merchantsCollecting', b.merchants_collecting)}
          </tbody>
        </table>
      </div>
      <p data-testid="dashboard-retention">
        {t('dashboard.retention', {
          still: b.retention.still_active,
          before: b.retention.active_previous_period,
        })}{' '}
        ({percent(b.retention.rate_bp)})
      </p>

      <h3>{t('dashboard.payments')}</h3>
      {b.payments.length === 0 ? (
        <p>{t('dashboard.noPayments')}</p>
      ) : (
        <div className="table">
          <table>
            <thead>
              <tr>
                <th>{t('dashboard.kind')}</th>
                <th>{t('dashboard.created')}</th>
                <th>{t('dashboard.completed')}</th>
                <th>{t('dashboard.failed')}</th>
                <th>{t('dashboard.abandoned')}</th>
                <th>{t('dashboard.inProgress')}</th>
                <th>{t('dashboard.successRate')}</th>
                <th>{t('dashboard.execution')}</th>
              </tr>
            </thead>
            <tbody>
              {b.payments.map((p) => (
                <tr key={p.kind} data-testid={`payments-${p.kind}`}>
                  <td>{t(`circuits.names.${p.kind}`)}</td>
                  <td>{p.created}</td>
                  <td>{p.completed}</td>
                  <td>{p.failed}</td>
                  <td>{p.abandoned}</td>
                  <td>{p.in_progress}</td>
                  <td>{percent(p.success_rate_bp)}</td>
                  <td>
                    {p.execution_seconds
                      ? `${seconds(p.execution_seconds.p50)} / ${seconds(p.execution_seconds.p95)}`
                      : t('dashboard.na')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h3>{t('dashboard.agents')}</h3>
      <div className="table">
        <table>
          <tbody>
            {line('pointsActive', b.agents.points_active)}
            {line('pointsServing', b.agents.points_serving)}
            {line('tillsOpen', b.agents.tills_open_now)}
            {line('deposits', b.agents.deposits)}
            {line('withdrawalsCompleted', b.agents.withdrawals_completed)}
            {line('withdrawalsNotServed', b.agents.withdrawals_not_served)}
            {line('serviceRate', percent(b.agents.withdrawal_service_rate_bp))}
            {line('deliveryTime', seconds(b.agents.delivery_seconds_p50))}
          </tbody>
        </table>
      </div>

      <h3>{t('dashboard.cashReduction')}</h3>
      <p>{t('dashboard.cashHelp')}</p>
      <div className="table">
        <table data-testid="dashboard-cash">
          <thead>
            <tr>
              <th>{t('dashboard.month')}</th>
              <th>{t('dashboard.entries')}</th>
              <th>{t('dashboard.withdrawals')}</th>
              <th>{t('dashboard.peopleWithdrawing')}</th>
              <th>{t('dashboard.electronicPayments')}</th>
              <th>{t('dashboard.cashOutRate')}</th>
              <th>{t('dashboard.electronicUseRate')}</th>
            </tr>
          </thead>
          <tbody>
            {b.cash_reduction.months.map((m) => (
              <tr key={m.month} data-testid={`cash-${m.month}`}>
                <td>{m.month}</td>
                <td>{m.entries}</td>
                <td>{m.withdrawals}</td>
                <td>{m.people_withdrawing}</td>
                <td>{m.electronic_payments}</td>
                <td>{percent(m.cash_out_rate_bp)}</td>
                <td>{percent(m.electronic_use_rate_bp)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p>{t('dashboard.merchantWithdrawals')}</p>
    </section>
  );
}

function Security({ d }: { d: OpsDashboard }) {
  const { t } = useI18n();
  const s = d.security;
  const ages = (b: OpsDashboard['security']['uncertain_now']['payments']) =>
    t('dashboard.ages', { a: b.under_1h, b: b.under_24h, c: b.over_24h });
  const label = (key: string) => {
    const text = t(`case.labels.${key}`);
    return text === `case.labels.${key}` ? key : text;
  };
  return (
    <section className="card" data-testid="dashboard-security">
      <h2>{t('dashboard.security')}</h2>
      <p data-testid="dashboard-circuits">
        {s.circuits_stopped.length === 0 ? (
          t('dashboard.noCircuitsStopped')
        ) : (
          <Link href="/circuits">
            {t('dashboard.circuitsStopped', {
              list: s.circuits_stopped.map((c) => t(`circuits.names.${c}`)).join(', '),
            })}
          </Link>
        )}
      </p>
      <h3>{t('dashboard.uncertain')}</h3>
      <ul>
        <li data-testid="uncertain-payments">
          {t('dashboard.pair', {
            label: t('dashboard.uncertainPayments'),
            value: ages(s.uncertain_now.payments),
          })}
        </li>
        <li data-testid="uncertain-cash">
          {t('dashboard.pair', {
            label: t('dashboard.uncertainCash'),
            value: ages(s.uncertain_now.cash_withdrawals),
          })}
        </li>
      </ul>
      <p data-testid="dashboard-reconciliation">
        {t('dashboard.reconciliation', {
          onTime: s.reconciliation_open.on_time,
          overdue: s.reconciliation_open.overdue,
        })}
      </p>
      <h3>{t('dashboard.risk')}</h3>
      <div className="table">
        <table>
          <tbody>
            <tr>
              <th scope="row">{t('dashboard.allowed')}</th>
              <td>{s.risk_decisions.allowed}</td>
            </tr>
            <tr>
              <th scope="row">{t('dashboard.stepUp')}</th>
              <td>{s.risk_decisions.step_up}</td>
            </tr>
            <tr>
              <th scope="row">{t('dashboard.heldForReview')}</th>
              <td>{s.risk_decisions.held_for_review}</td>
            </tr>
            <tr data-testid="dashboard-denied">
              <th scope="row">{t('dashboard.denied')}</th>
              <td>{s.risk_decisions.denied}</td>
            </tr>
            <tr>
              <th scope="row">{t('dashboard.duplicates')}</th>
              <td data-testid="dashboard-duplicates">
                {t('dashboard.duplicatesValue', {
                  replayed: s.duplicates_absorbed.replayed,
                  running: s.duplicates_absorbed.refused_while_running,
                })}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p>
        {t('dashboard.reviews', { through: s.reviews.let_through, refused: s.reviews.refused })}
      </p>
      <p>{t('dashboard.pins', { locked: s.pins_now.locked, blocked: s.pins_now.blocked })}</p>

      <h3>{t('dashboard.recoveries')}</h3>
      {s.recoveries.length === 0 ? (
        <p>{t('dashboard.none')}</p>
      ) : (
        <ul>
          {s.recoveries.map((r) => (
            <li key={`${r.method}-${r.status}`}>
              {t('dashboard.pair', {
                label: `${label(r.method)} · ${label(r.status)}`,
                value: r.count,
              })}
            </li>
          ))}
        </ul>
      )}
      <h3>{t('dashboard.disputes')}</h3>
      {s.disputes.length === 0 ? (
        <p>{t('dashboard.none')}</p>
      ) : (
        <ul data-testid="dashboard-disputes">
          {s.disputes.map((r) => (
            <li key={r.category}>
              {t('dashboard.pair', { label: label(r.category), value: r.opened })} (
              {t('dashboard.stillOpen', { count: r.still_open })})
            </li>
          ))}
        </ul>
      )}
      <h3>{t('dashboard.byPoint')}</h3>
      {s.disputes_by_point.length === 0 ? (
        <p>{t('dashboard.none')}</p>
      ) : (
        <ul data-testid="dashboard-points">
          {s.disputes_by_point.map((p) => (
            <li key={p.point_id}>
              {t('dashboard.pair', { label: `${p.name}, ${p.city}`, value: p.count })}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
