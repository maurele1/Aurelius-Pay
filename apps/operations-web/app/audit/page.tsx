'use client';

import { useState } from 'react';
import type { AccessEntry, AuditEvent, AuditFilters } from '../../src/api/client';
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

type Log = 'events' | 'access';
const FILTERS: Record<Log, string[]> = {
  events: ['action', 'actor', 'object_type', 'object_id'],
  access: ['staff', 'subject', 'case_type'],
};

/**
 * The audit trail, read only, for auditors (ADR-0015): staff actions and staff access to
 * customer data, newest first, with filters and a CSV export. Each reading and each export is
 * itself recorded.
 */
export default function AuditPage() {
  const { t } = useI18n();
  const { api } = useServices();
  const signedIn = useSignedIn();
  const stepUp = useStepUp();
  const errorText = useErrorText();
  const date = useDateText();
  const [log, setLog] = useState<Log>('events');
  const [filters, setFilters] = useState<AuditFilters>({});
  const [events, setEvents] = useState<AuditEvent[] | null>(null);
  const [entries, setEntries] = useState<AccessEntry[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!signedIn) return null;

  /** Only this log's filters, with dates as ISO instants. */
  const applied = (): AuditFilters => {
    const out: AuditFilters = {};
    for (const k of [...FILTERS[log], 'from', 'to']) {
      const v = (filters[k] ?? '').trim();
      if (v === '') continue;
      out[k] = k === 'from' || k === 'to' ? new Date(v).toISOString() : v;
    }
    return out;
  };

  const load = async (before?: string) => {
    setBusy(true);
    setError(null);
    try {
      const f = before ? { ...applied(), before } : applied();
      if (log === 'events') {
        const r = await api.auditEvents(f);
        setEvents((prev) => (before && prev ? [...prev, ...r.events] : r.events));
        setNext(r.next_before);
      } else {
        const r = await api.auditAccess(f);
        setEntries((prev) => (before && prev ? [...prev, ...r.entries] : r.entries));
        setNext(r.next_before);
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const exportCsv = async () => {
    setBusy(true);
    setError(null);
    try {
      const csv = await stepUp(() => api.auditExport(log, applied()));
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `audit-${log}-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const switchTo = (l: Log) => {
    setLog(l);
    setEvents(null);
    setEntries(null);
    setNext(null);
  };

  return (
    <Page title={t('audit.title')} nav>
      <p className="notice info">{t('audit.help')}</p>
      <nav className="menu" aria-label={t('audit.title')}>
        {(['events', 'access'] as const).map((l) => (
          <button
            key={l}
            type="button"
            className={l === log ? '' : 'secondary'}
            aria-pressed={l === log}
            onClick={() => switchTo(l)}
          >
            {t(`audit.logs.${l}`)}
          </button>
        ))}
      </nav>
      <section className="card">
        {['from', 'to'].map((k) => (
          <label key={k} className="field">
            <span>{t(`audit.filters.${k}`)}</span>
            <input
              type="datetime-local"
              name={k}
              value={filters[k] ?? ''}
              onChange={(e) => setFilters({ ...filters, [k]: e.target.value })}
            />
          </label>
        ))}
        {FILTERS[log].map((k) => (
          <Field
            key={k}
            label={t(`audit.filters.${k}`)}
            name={k}
            value={filters[k] ?? ''}
            onChange={(v) => setFilters({ ...filters, [k]: v })}
          />
        ))}
        <button
          type="button"
          data-testid="audit-search"
          disabled={busy}
          onClick={() => void load()}
        >
          {t('audit.search')}
        </button>{' '}
        <button
          type="button"
          className="secondary"
          data-testid="audit-export"
          disabled={busy}
          onClick={() => void exportCsv()}
        >
          {t('audit.export')}
        </button>
        <p>{t('audit.exportHelp')}</p>
      </section>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {log === 'events' && events ? (
        events.length === 0 ? (
          <p>{t('audit.empty')}</p>
        ) : (
          <div className="table">
            <table>
              <thead>
                <tr>
                  <th>{t('audit.cols.at')}</th>
                  <th>{t('audit.cols.actor')}</th>
                  <th>{t('audit.cols.action')}</th>
                  <th>{t('audit.cols.object')}</th>
                  <th>{t('audit.cols.details')}</th>
                </tr>
              </thead>
              <tbody>
                {events.map((e) => (
                  <tr key={e.id} data-testid={`event-${e.id}`}>
                    <td>{date(e.at)}</td>
                    <td>{e.actor ? (e.actor.staff_name ?? e.actor.user_id) : t('audit.system')}</td>
                    <td>
                      <code>{e.action}</code>
                    </td>
                    <td>
                      {e.object_type}
                      {e.object_id ? ` ${e.object_id}` : ''}
                    </td>
                    <td>
                      <code>{JSON.stringify(e.details)}</code>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : null}
      {log === 'access' && entries ? (
        entries.length === 0 ? (
          <p>{t('audit.empty')}</p>
        ) : (
          <div className="table">
            <table>
              <thead>
                <tr>
                  <th>{t('audit.cols.at')}</th>
                  <th>{t('audit.cols.staff')}</th>
                  <th>{t('audit.cols.subject')}</th>
                  <th>{t('audit.cols.case')}</th>
                  <th>{t('audit.cols.purpose')}</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((e) => (
                  <tr key={e.id} data-testid={`access-${e.id}`}>
                    <td>{date(e.at)}</td>
                    <td>{e.staff.display_name}</td>
                    <td>
                      <code>{e.subject_user_id}</code>
                    </td>
                    <td>
                      {e.case_type} {e.case_id}
                    </td>
                    <td>{e.purpose}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : null}
      {next ? (
        <button type="button" className="secondary" disabled={busy} onClick={() => void load(next)}>
          {t('audit.more')}
        </button>
      ) : null}
    </Page>
  );
}
