'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { FundingMethodRow, FundingMethodSettings } from '../../src/api/client';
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
 * Funding methods per country (ADR-0028): MTN MoMo, Orange Money, card, transfer partner. Each has
 * a connector built in the code and starts closed. Compliance prepares a change, finance approves it
 * on the requests page; never the same person.
 */
export default function FundingMethodsPage() {
  const { t } = useI18n();
  const { api } = useServices();
  const signedIn = useSignedIn();
  const { res, reload } = useResource(() => api.opsFundingMethods(), [api]);
  const [editing, setEditing] = useState<FundingMethodSettings | null>(null);
  if (!signedIn) return null;

  return (
    <Page title={t('fundingMethods.title')} nav>
      <p className="notice info">{t('fundingMethods.help')}</p>
      <StateView res={res} onRetry={reload}>
        {(d) => (
          <>
            {d.funding_methods.map((m) => (
              <MethodCard
                key={`${m.country}-${m.method}`}
                row={m}
                canPrepare={d.can_prepare && editing === null}
                onEdit={() => setEditing(pick(m))}
              />
            ))}
            {d.can_prepare && editing !== null ? (
              <MethodForm
                key={`${editing.country}-${editing.method}`}
                initial={editing}
                connectors={d.connectors}
                onCancel={() => setEditing(null)}
                onDone={() => {
                  setEditing(null);
                  reload();
                }}
              />
            ) : null}
          </>
        )}
      </StateView>
    </Page>
  );
}

function MethodCard({
  row: m,
  canPrepare,
  onEdit,
}: {
  row: FundingMethodRow;
  canPrepare: boolean;
  onEdit: () => void;
}) {
  const { t } = useI18n();
  const date = useDateText();
  const id = `${m.country}-${m.method}`;
  return (
    <section className="card" data-testid={`funding-${id}`}>
      <h2>
        {t(`fundingMethods.names.${m.method}`)} ({m.country}){' '}
        <span className="badge" data-testid="funding-state">
          {t(m.enabled ? 'fundingMethods.open' : 'fundingMethods.closed')}
        </span>{' '}
        {m.simulation ? <span className="badge">{t('fundingMethods.simulation')}</span> : null}
      </h2>
      <p>
        {t('fundingMethods.connector', { name: m.connector })} ·{' '}
        {m.provider_name
          ? t('fundingMethods.provider', { name: m.provider_name })
          : t('fundingMethods.noProvider')}
      </p>
      <p>{t('fundingMethods.updated', { date: date(m.updated_at) })}</p>
      {m.pending_request_id ? (
        <p data-testid="funding-pending">
          {t('fundingMethods.pending')}{' '}
          <Link href="/requests">{t('fundingMethods.seeRequests')}</Link>
        </p>
      ) : canPrepare ? (
        <button type="button" data-testid={`edit-${id}`} onClick={onEdit}>
          {t('fundingMethods.edit')}
        </button>
      ) : null}
    </section>
  );
}

function MethodForm({
  initial,
  connectors,
  onCancel,
  onDone,
}: {
  initial: FundingMethodSettings;
  connectors: string[];
  onCancel: () => void;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const { api } = useServices();
  const stepUp = useStepUp();
  const errorText = useErrorText();
  const [enabled, setEnabled] = useState(initial.enabled);
  const [connector, setConnector] = useState(initial.connector);
  const [provider, setProvider] = useState(initial.provider_name ?? '');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const fundingMethod: FundingMethodSettings = {
    country: initial.country,
    method: initial.method,
    connector,
    provider_name: provider.trim() === '' ? null : provider.trim(),
    enabled,
  };
  const ready = connector !== '' && reason.trim().length >= 5;

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await stepUp(() =>
        api.createRequest({
          kind: 'FUNDING_METHOD_CHANGE',
          reason: reason.trim(),
          funding_method: fundingMethod,
        }),
      );
      setDone(true);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <section className="card" data-testid="funding-form">
        <Notice>{t('fundingMethods.requested')}</Notice>
        <p>
          <Link href="/requests">{t('fundingMethods.seeRequests')}</Link>{' '}
          <button type="button" className="link" onClick={onDone}>
            {t('fundingMethods.back')}
          </button>
        </p>
      </section>
    );
  }
  return (
    <section className="card" data-testid="funding-form">
      <h2>
        {t('fundingMethods.editTitle', {
          method: t(`fundingMethods.names.${initial.method}`),
          country: initial.country,
        })}
      </h2>
      <label className="field">
        <span>{t('fundingMethods.enabled')}</span>
        <input
          type="checkbox"
          name="enabled"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
        />
      </label>
      <label className="field">
        <span>{t('fundingMethods.connectorLabel')}</span>
        <select name="connector" value={connector} onChange={(e) => setConnector(e.target.value)}>
          {connectors.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </label>
      <p className="notice info">{t('fundingMethods.connectorHelp')}</p>
      <Field
        label={t('fundingMethods.providerName')}
        name="provider_name"
        value={provider}
        onChange={setProvider}
      />
      <Field label={t('fundingMethods.reason')} name="reason" value={reason} onChange={setReason} />
      {error ? <Notice tone="error">{error}</Notice> : null}
      <button
        type="button"
        data-testid="prepare-funding"
        disabled={busy || !ready}
        onClick={() => void submit()}
      >
        {t('fundingMethods.prepare')}
      </button>{' '}
      <button type="button" className="link" onClick={onCancel}>
        {t('fundingMethods.cancel')}
      </button>
    </section>
  );
}

function pick(m: FundingMethodRow): FundingMethodSettings {
  return {
    country: m.country,
    method: m.method,
    connector: m.connector,
    provider_name: m.provider_name,
    enabled: m.enabled,
  };
}
