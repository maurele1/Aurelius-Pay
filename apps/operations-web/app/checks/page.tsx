'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useI18n } from '../../src/i18n';
import { useServices } from '../../src/services';
import {
  Field,
  Notice,
  Page,
  useDateText,
  useErrorText,
  useSignedIn,
  useStepUp,
} from '../../src/ui/components';
import { StateView } from '../../src/ui/state';
import { useResource } from '../../src/ui/use-resource';

/**
 * Daily ledger checks (ADR-0015): each run at 00:30 in the accounting time zone, with the gaps it found. A gap
 * is never fixed automatically: it opens a reconciliation item in the finance queue. Finance can
 * also report a partner settlement mismatch by hand.
 */
export default function ChecksPage() {
  const { t } = useI18n();
  const { api } = useServices();
  const signedIn = useSignedIn();
  const me = useResource(() => api.me(), [api]);
  const { res, reload } = useResource(() => api.ledgerChecks(), [api]);
  const date = useDateText();
  if (!signedIn) return null;
  const finance = me.res.state === 'ready' && me.res.data.roles.includes('FINANCE');

  return (
    <Page title={t('checks.title')} nav>
      <p className="notice info">{t('checks.help')}</p>
      <p>
        <Link href="/queues/reconciliation">{t('checks.queue')}</Link>
      </p>
      {finance ? <MismatchForm /> : null}
      <StateView res={res} onRetry={reload}>
        {(d) =>
          d.runs.length === 0 ? (
            <p>{t('checks.empty')}</p>
          ) : (
            <div className="table">
              <table>
                <thead>
                  <tr>
                    <th>{t('checks.businessDate')}</th>
                    <th>{t('checks.status')}</th>
                    <th>{t('checks.findings')}</th>
                    <th>{t('checks.finished')}</th>
                  </tr>
                </thead>
                <tbody>
                  {d.runs.map((r) => (
                    <tr key={r.run_id} data-testid={`run-${r.business_date}`}>
                      <td>{r.business_date}</td>
                      <td>
                        <span className={`badge ${r.status === 'FAILED' ? 'error' : ''}`}>
                          {t(`checks.statuses.${r.status}`)}
                        </span>
                      </td>
                      <td>{r.findings}</td>
                      <td>{date(r.finished_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
      </StateView>
    </Page>
  );
}

/** A partner settlement that does not match the ledger: opens an item for finance. */
function MismatchForm() {
  const { t } = useI18n();
  const { api } = useServices();
  const stepUp = useStepUp();
  const errorText = useErrorText();
  const [amount, setAmount] = useState('');
  const [description, setDescription] = useState('');
  // The currencies in use come from the configured countries (ADR-0026).
  const countries = useResource(() => api.countries(), [api]);
  const currencies =
    countries.res.state === 'ready'
      ? [...new Set(countries.res.data.countries.map((c) => c.currency))].sort()
      : [];
  const [chosen, setChosen] = useState<string | null>(null);
  const currency = chosen ?? currencies[0] ?? null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const ready =
    currency !== null && /^-?[1-9][0-9]{0,15}$/.test(amount) && description.trim().length >= 5;

  const submit = async () => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const r = await stepUp(() =>
        api.reportMismatch({
          currency: currency!,
          difference_minor: amount,
          description: description.trim(),
        }),
      );
      setDone(r.reference);
      setAmount('');
      setDescription('');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card" data-testid="mismatch-form">
      <h2>{t('checks.reportTitle')}</h2>
      <p>{t('checks.reportBody')}</p>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {done ? <Notice>{t('checks.reported', { reference: done })}</Notice> : null}
      <label>
        {t('checks.currency')}{' '}
        <select
          name="currency"
          value={currency ?? ''}
          onChange={(e) => setChosen(e.target.value || null)}
        >
          {currencies.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </label>
      <Field
        label={t('checks.difference')}
        name="difference_minor"
        value={amount}
        onChange={setAmount}
      />
      <Field
        label={t('checks.description')}
        name="description"
        value={description}
        onChange={setDescription}
      />
      <button
        type="button"
        data-testid="submit-mismatch"
        disabled={busy || !ready}
        onClick={() => void submit()}
      >
        {t('checks.report')}
      </button>
    </section>
  );
}
