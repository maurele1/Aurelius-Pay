'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { CASE_SLUGS, type CaseType, type QueueItem, type StaffRole } from '../api/client';
import { useI18n } from '../i18n';
import { useDateText } from './components';
import { formatMinor } from '../api/client';

/**
 * Which queues each role opens, for the menu only: the server checks the role on every call
 * (ADR-0014), so this list never grants anything.
 */
export const QUEUE_ROLES: Record<CaseType, readonly StaffRole[]> = {
  RISK_REVIEW: ['FRAUD', 'AUDITOR'],
  RECOVERY: ['SUPPORT', 'COMPLIANCE', 'AUDITOR'],
  KYC: ['COMPLIANCE', 'AUDITOR'],
  KYB: ['COMPLIANCE', 'AUDITOR'],
  DISPUTE: ['SUPPORT', 'FINANCE', 'AUDITOR'],
  RECONCILIATION: ['FINANCE', 'AUDITOR'],
  CLOSURE: ['SUPPORT', 'COMPLIANCE', 'AUDITOR'],
  DATA_RIGHTS: ['COMPLIANCE', 'SUPPORT', 'AUDITOR'],
  SUPPORT: ['SUPPORT', 'AUDITOR'],
};

export const queuesFor = (roles: readonly StaffRole[]) =>
  (Object.keys(QUEUE_ROLES) as CaseType[]).filter((t) =>
    QUEUE_ROLES[t].some((r) => roles.includes(r)),
  );

export const caseHref = (type: CaseType, id: string) => `/cases/${CASE_SLUGS[type]}/${id}`;

/** An amount in minor units (a string, never a float), grouped for reading. */
export function useAmountText() {
  const { lang } = useI18n();
  return (minor: string, currency: string | null) => {
    // Each currency with its ISO decimals (ADR-0026), never through a float.
    if (currency === null) return BigInt(minor).toLocaleString(lang === 'fr' ? 'fr-FR' : 'en-GB');
    return formatMinor(minor, currency, lang);
  };
}

/** A queue or search result: what the case is about, never who (a case must be opened). */
export function CaseList({ items, empty }: { items: QueueItem[]; empty: string }) {
  const { t } = useI18n();
  const date = useDateText();
  const amount = useAmountText();
  if (items.length === 0) return <p data-testid="state-empty">{empty}</p>;
  return (
    <ul className="cases">
      {items.map((i) => (
        <li key={`${i.case_type}-${i.case_id}`} className="card" data-testid={`case-${i.case_id}`}>
          <Link href={caseHref(i.case_type, i.case_id)}>
            {t(`queues.types.${i.case_type}`)}
            {i.reference ? ` ${i.reference}` : ''}
          </Link>{' '}
          <span className="badge">{statusText(t, i.status)}</span>
          <p>
            {[
              i.label ? labelText(t, i.label) : null,
              i.amount_minor ? amount(i.amount_minor, i.currency) : null,
              date(i.created_at),
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {i.assigned_to ? <p>{t('queues.assigned', { name: i.assigned_to })}</p> : null}
          {i.pending_request_id ? (
            <p className="notice info">{t('queues.pendingRequest')}</p>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

type T = (key: string, vars?: Record<string, string | number>) => string;

/** A known code shown in the portal's language; an unknown one as is. */
export const codeText = (t: T, group: string, code: string) => {
  const text = t(`${group}.${code}`);
  return text === `${group}.${code}` ? code : text;
};
export const statusText = (t: T, s: string) => codeText(t, 'case.statuses', s);
const labelText = (t: T, s: string) => codeText(t, 'case.labels', s);

/** The case's details: only the data this kind of case needs, as the API sends it. */
export function Details({
  data,
  currency,
}: {
  data: Record<string, unknown>;
  currency: string | null;
}) {
  const { t } = useI18n();
  const date = useDateText();
  const amount = useAmountText();
  const code = (v: string) => (/^[A-Z][A-Z0-9_]*$/.test(v) ? codeText(t, 'case.labels', v) : v);
  const value = (key: string, v: unknown): ReactNode => {
    if (v === null || v === undefined || v === '') return '—';
    if (typeof v === 'boolean') return v ? t('common.yes') : t('common.no');
    if (typeof v === 'string' && key.endsWith('_minor')) return amount(v, currency);
    if (typeof v === 'string' && (key === 'at' || key.endsWith('_at'))) return date(v);
    if (Array.isArray(v)) {
      if (v.length === 0) return '—';
      if (v.every((x): x is string => typeof x === 'string')) return v.map(code).join(', ');
      return (
        <ol>
          {v.map((x, n) => (
            <li key={n}>{value('', x)}</li>
          ))}
        </ol>
      );
    }
    if (typeof v === 'object')
      return <Details data={v as Record<string, unknown>} currency={currency} />;
    // Codes (ALL_CAPS) are translated; free text, names and numbers are shown as written.
    if (typeof v === 'string') return code(v);
    return typeof v === 'number' || typeof v === 'bigint' ? v.toString() : '—';
  };
  return (
    <dl className="details">
      {Object.entries(data)
        .filter(([k]) => k !== 'currency')
        .map(([k, v]) => (
          <div key={k}>
            <dt>{codeText(t, 'case.fields', k)}</dt>
            <dd data-testid={`field-${k}`}>{value(k, v)}</dd>
          </div>
        ))}
    </dl>
  );
}
