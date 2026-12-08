'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { OpsRequest, OpsRequestStatus } from '../../src/api/client';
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
import { caseHref, useAmountText } from '../../src/ui/cases';
import { StateView } from '../../src/ui/state';
import { useResource } from '../../src/ui/use-resource';

const STATUSES: OpsRequestStatus[] = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED'];

/**
 * Two-person requests. The approver is never the initiator nor the person concerned (the server
 * and the database refuse it; the buttons only follow can_decide). An approved enrollment shows
 * its code once, here, and never again.
 */
export default function RequestsPage() {
  const { t } = useI18n();
  const { api } = useServices();
  const signedIn = useSignedIn();
  const [status, setStatus] = useState<OpsRequestStatus | ''>('PENDING');
  const [code, setCode] = useState<OpsRequest | null>(null);
  const { res, reload } = useResource(() => api.requests(status || undefined), [api, status]);
  if (!signedIn) return null;

  return (
    <Page title={t('requests.title')} nav>
      {code?.enrollment_code ? <CodeCard request={code} /> : null}
      <label className="field">
        <span>{t('requests.filter')}</span>
        <select
          name="status"
          value={status}
          onChange={(e) => setStatus(e.target.value as OpsRequestStatus | '')}
        >
          <option value="">{t('requests.all')}</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {t(`requests.statuses.${s}`)}
            </option>
          ))}
        </select>
      </label>
      <StateView
        res={res}
        onRetry={reload}
        isEmpty={(d) => d.requests.length === 0}
        emptyText={t('requests.empty')}
      >
        {(d) =>
          d.requests.map((r) => (
            <RequestCard
              key={r.request_id}
              request={r}
              onDone={(out) => {
                if (out.enrollment_code) setCode(out);
                reload();
              }}
            />
          ))
        }
      </StateView>
    </Page>
  );
}

function CodeCard({ request }: { request: OpsRequest }) {
  const { t } = useI18n();
  const date = useDateText();
  return (
    <section className="card" data-testid="enrollment-code" role="status">
      <h2>{t('requests.codeTitle')}</h2>
      <p className="code">{request.enrollment_code}</p>
      <p>
        {t('requests.codeBody', {
          name: request.subject?.display_name ?? '',
          date: date(request.enrollment_code_expires_at ?? request.expires_at),
        })}
      </p>
    </section>
  );
}

function RequestCard({
  request: r,
  onDone,
}: {
  request: OpsRequest;
  onDone: (out: OpsRequest) => void;
}) {
  const { t } = useI18n();
  const { api } = useServices();
  const stepUp = useStepUp();
  const errorText = useErrorText();
  const date = useDateText();
  const amount = useAmountText();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const act = async (run: () => Promise<OpsRequest>) => {
    setBusy(true);
    setError(null);
    try {
      onDone(await run());
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const roles = r.payload['roles'];
  const role = r.payload['role'];
  const credit = r.payload['amount_minor'];
  const currency = r.payload['currency'];
  const rule = r.payload['rule'] as Record<string, unknown> | undefined;
  const direction = r.payload['direction'];
  const circuit = r.payload['circuit'];
  const country = r.kind === 'COUNTRY_CHANGE' ? r.payload : null;
  const funding = r.kind === 'FUNDING_METHOD_CHANGE' ? r.payload : null;

  return (
    <section className="card" data-testid={`request-${r.request_id}`}>
      <h3>
        {t(`requests.kinds.${r.kind}`)}{' '}
        <span className="badge">{t(`requests.statuses.${r.status}`)}</span>
      </h3>
      {r.subject ? <p>{t('requests.subject', { name: r.subject.display_name })}</p> : null}
      {Array.isArray(roles) ? (
        <p>
          {t('requests.payloadRoles', {
            roles: roles.map((x) => t(`roles.${String(x)}`)).join(', '),
          })}
        </p>
      ) : null}
      {typeof role === 'string' ? (
        <p>{t('requests.payloadRole', { role: t(`roles.${role}`) })}</p>
      ) : null}
      {rule && typeof rule === 'object' ? (
        <p data-testid="request-rule">
          {t('requests.payloadRule', {
            code: text(rule['rule_code'] ?? rule['tax_code']),
            version: text(rule['version']),
            rate: (Number(rule['rate_bp']) / 100).toLocaleString(),
            date: typeof rule['effective_from'] === 'string' ? date(rule['effective_from']) : '',
          })}
        </p>
      ) : null}
      {r.payload['action'] === 'END' && typeof r.payload['ends_at'] === 'string' ? (
        <p>{t('requests.payloadEnd', { date: date(r.payload['ends_at']) })}</p>
      ) : null}
      {typeof circuit === 'string' ? (
        <p data-testid="request-circuit">
          {t('requests.payloadCircuit', { circuit: t(`circuits.names.${circuit}`) })}
        </p>
      ) : null}
      {funding ? (
        <p data-testid="request-funding-method">
          {t('requests.payloadFundingMethod', {
            method: t(`fundingMethods.names.${text(funding['method'])}`),
            country: text(funding['country']),
            state: t(funding['enabled'] === true ? 'fundingMethods.open' : 'fundingMethods.closed'),
            connector: text(funding['connector']),
          })}
        </p>
      ) : null}
      {country ? (
        <p data-testid="request-country">
          {t('requests.payloadCountry', {
            code: text(country['code']),
            currency: text(country['currency']),
            bank: [country['partner_bank_name'], country['partner_bank']]
              .filter((x) => typeof x === 'string')
              .join(' / '),
            domain: text(country['link_domain'] ?? '—'),
            hosting: [country['hosting_provider'], country['hosting_region']]
              .filter((x) => typeof x === 'string')
              .join(' · '),
          })}
        </p>
      ) : null}
      {typeof direction === 'string' ? (
        <p data-testid="request-adjustment">
          {t('requests.payloadAdjustment', {
            direction: t(`case.directions.${direction}`),
            account: text(r.payload['account_number']),
            counterpart: t(`case.counterparts.${String(r.payload['counterpart'])}`),
          })}
        </p>
      ) : null}
      {typeof credit === 'string' ? (
        <p data-testid="request-amount">
          {t('requests.payloadAmount', {
            amount: amount(credit, typeof currency === 'string' ? currency : null),
          })}
        </p>
      ) : null}
      {r.case ? (
        <p>
          <Link href={caseHref(r.case.case_type, r.case.case_id)}>{t('requests.openCase')}</Link>
        </p>
      ) : null}
      <p>{t('requests.reason', { reason: r.reason })}</p>
      <p className="notice info">
        {t('requests.initiated', { name: r.initiated_by.display_name })}
        {r.decided_by ? ` · ${t('requests.decided', { name: r.decided_by.display_name })}` : ''}
        {r.status === 'PENDING' ? ` · ${t('requests.expires', { date: date(r.expires_at) })}` : ''}
      </p>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {r.can_decide ? (
        <>
          <Field label={t('requests.note')} name="note" value={note} onChange={setNote} />
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void act(() =>
                stepUp(() => api.decide(r.request_id, 'APPROVE', note.trim() || undefined)),
              )
            }
          >
            {t('requests.approve')}
          </button>{' '}
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() =>
              void act(() =>
                stepUp(() => api.decide(r.request_id, 'REJECT', note.trim() || undefined)),
              )
            }
          >
            {t('requests.reject')}
          </button>
        </>
      ) : r.status === 'PENDING' ? (
        <p className="notice info">
          {t('requests.approverRole', { role: t(`roles.${r.approver_role}`) })}
          {r.initiated_by.is_me || r.subject?.is_me ? ` — ${t('requests.ownRequest')}` : ''}
        </p>
      ) : null}
      {r.can_cancel ? (
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => void act(() => api.cancel(r.request_id))}
        >
          {t('requests.cancel')}
        </button>
      ) : null}
    </section>
  );
}

/** A payload value shown as text (a string or a number), else nothing. */
const text = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
