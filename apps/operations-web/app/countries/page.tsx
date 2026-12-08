'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { CountryRow, CountrySettings } from '../../src/api/client';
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
 * Countries (ADR-0027): each country's currency, time zone, opening, partner bank, link domain and
 * hosting. Compliance prepares a change, finance approves it on the requests page; never the same
 * person. Hosting is recorded only, and a new domain reaches the mobile apps with a new build.
 */
export default function CountriesPage() {
  const { t } = useI18n();
  const { api } = useServices();
  const signedIn = useSignedIn();
  const { res, reload } = useResource(() => api.opsCountries(), [api]);
  const [editing, setEditing] = useState<CountrySettings | 'new' | null>(null);
  if (!signedIn) return null;

  return (
    <Page title={t('countries.title')} nav>
      <p className="notice info">{t('countries.help')}</p>
      <StateView res={res} onRetry={reload}>
        {(d) => (
          <>
            {d.countries.map((c) => (
              <CountryCard
                key={c.code}
                country={c}
                canPrepare={d.can_prepare}
                onEdit={() => setEditing(pick(c))}
              />
            ))}
            {d.can_prepare && editing === null ? (
              <p>
                <button type="button" data-testid="add-country" onClick={() => setEditing('new')}>
                  {t('countries.add')}
                </button>
              </p>
            ) : null}
            {d.can_prepare && editing !== null ? (
              <CountryForm
                key={editing === 'new' ? 'new' : editing.code}
                initial={editing === 'new' ? null : editing}
                currencies={d.currencies}
                connectors={d.bank_connectors}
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

function CountryCard({
  country: c,
  canPrepare,
  onEdit,
}: {
  country: CountryRow;
  canPrepare: boolean;
  onEdit: () => void;
}) {
  const { t, lang } = useI18n();
  const date = useDateText();
  const none = t('countries.notRecorded');
  return (
    <section className="card" data-testid={`country-${c.code}`}>
      <h2>
        {countryName(c.code, lang)} ({c.code}){' '}
        <span className="badge" data-testid="country-opening">
          {t(c.opening_enabled ? 'countries.open' : 'countries.closed')}
        </span>
      </h2>
      <dl>
        <dt>{t('countries.currency')}</dt>
        <dd>{c.currency}</dd>
        <dt>{t('countries.timeZone')}</dt>
        <dd>{c.time_zone}</dd>
        <dt>{t('countries.bank')}</dt>
        <dd data-testid="country-bank">
          {c.partner_bank_name ?? none} · {t('countries.connector', { name: c.partner_bank })}
        </dd>
        <dt>{t('countries.domain')}</dt>
        <dd>{c.link_domain ?? none}</dd>
        <dt>{t('countries.hosting')}</dt>
        <dd>
          {c.hosting_provider || c.hosting_region
            ? [c.hosting_provider, c.hosting_region].filter(Boolean).join(' · ')
            : none}
        </dd>
      </dl>
      <p>{t('countries.updated', { date: date(c.updated_at) })}</p>
      {c.pending_request_id ? (
        <p data-testid="country-pending">
          {t('countries.pending')} <Link href="/requests">{t('countries.seeRequests')}</Link>
        </p>
      ) : canPrepare ? (
        <button type="button" data-testid={`edit-${c.code}`} onClick={onEdit}>
          {t('countries.edit')}
        </button>
      ) : null}
    </section>
  );
}

function CountryForm({
  initial,
  currencies,
  connectors,
  onCancel,
  onDone,
}: {
  initial: CountrySettings | null;
  currencies: string[];
  connectors: string[];
  onCancel: () => void;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const { api } = useServices();
  const stepUp = useStepUp();
  const errorText = useErrorText();
  const [code, setCode] = useState(initial?.code ?? '');
  const [currency, setCurrency] = useState(initial?.currency ?? currencies[0] ?? '');
  const [timeZone, setTimeZone] = useState(initial?.time_zone ?? '');
  const [opening, setOpening] = useState(initial?.opening_enabled ?? false);
  const [bank, setBank] = useState(initial?.partner_bank ?? connectors[0] ?? '');
  const [bankName, setBankName] = useState(initial?.partner_bank_name ?? '');
  const [domain, setDomain] = useState(initial?.link_domain ?? '');
  const [provider, setProvider] = useState(initial?.hosting_provider ?? '');
  const [region, setRegion] = useState(initial?.hosting_region ?? '');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const orNull = (v: string) => (v.trim() === '' ? null : v.trim());
  const country: CountrySettings = {
    code: code.trim().toUpperCase(),
    currency,
    time_zone: timeZone.trim(),
    opening_enabled: opening,
    partner_bank: bank,
    partner_bank_name: orNull(bankName),
    link_domain: orNull(domain)?.toLowerCase() ?? null,
    hosting_provider: orNull(provider),
    hosting_region: orNull(region),
  };
  const ready =
    /^[A-Z]{2}$/.test(country.code) &&
    currency !== '' &&
    country.time_zone !== '' &&
    bank !== '' &&
    reason.trim().length >= 5;
  const domainChanged = (initial?.link_domain ?? null) !== country.link_domain;

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await stepUp(() =>
        api.createRequest({ kind: 'COUNTRY_CHANGE', reason: reason.trim(), country }),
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
      <section className="card" data-testid="country-form">
        <Notice>{t('countries.requested')}</Notice>
        <p>
          <Link href="/requests">{t('countries.seeRequests')}</Link>{' '}
          <button type="button" className="link" onClick={onDone}>
            {t('countries.back')}
          </button>
        </p>
      </section>
    );
  }
  return (
    <section className="card" data-testid="country-form">
      <h2>{initial ? t('countries.editTitle', { code: initial.code }) : t('countries.add')}</h2>
      {initial ? null : (
        <Field label={t('countries.code')} name="code" value={code} onChange={setCode} />
      )}
      {initial ? (
        <p>{t('countries.currencyFixed', { currency: initial.currency })}</p>
      ) : (
        <label className="field">
          <span>{t('countries.currency')}</span>
          <select name="currency" value={currency} onChange={(e) => setCurrency(e.target.value)}>
            {currencies.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
      )}
      <Field
        label={t('countries.timeZone')}
        name="time_zone"
        value={timeZone}
        onChange={setTimeZone}
      />
      <label className="field">
        <span>{t('countries.opening')}</span>
        <input
          type="checkbox"
          name="opening_enabled"
          checked={opening}
          onChange={(e) => setOpening(e.target.checked)}
        />
      </label>
      <label className="field">
        <span>{t('countries.connectorLabel')}</span>
        <select name="partner_bank" value={bank} onChange={(e) => setBank(e.target.value)}>
          {connectors.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </label>
      <p className="notice info">{t('countries.connectorHelp')}</p>
      <Field
        label={t('countries.bankName')}
        name="partner_bank_name"
        value={bankName}
        onChange={setBankName}
      />
      <Field label={t('countries.domain')} name="link_domain" value={domain} onChange={setDomain} />
      {domainChanged ? (
        <p className="notice info" data-testid="domain-help">
          {t('countries.domainHelp')}
        </p>
      ) : null}
      <Field
        label={t('countries.hostingProvider')}
        name="hosting_provider"
        value={provider}
        onChange={setProvider}
      />
      <Field
        label={t('countries.hostingRegion')}
        name="hosting_region"
        value={region}
        onChange={setRegion}
      />
      <p className="notice info">{t('countries.hostingHelp')}</p>
      <Field label={t('countries.reason')} name="reason" value={reason} onChange={setReason} />
      {error ? <Notice tone="error">{error}</Notice> : null}
      <button
        type="button"
        data-testid="prepare-country"
        disabled={busy || !ready}
        onClick={() => void submit()}
      >
        {t('countries.prepare')}
      </button>{' '}
      <button type="button" className="link" onClick={onCancel}>
        {t('countries.cancel')}
      </button>
    </section>
  );
}

function pick(c: CountryRow): CountrySettings {
  return {
    code: c.code,
    currency: c.currency,
    time_zone: c.time_zone,
    opening_enabled: c.opening_enabled,
    partner_bank: c.partner_bank,
    partner_bank_name: c.partner_bank_name,
    link_domain: c.link_domain,
    hosting_provider: c.hosting_provider,
    hosting_region: c.hosting_region,
  };
}

function countryName(code: string, lang: string) {
  try {
    return new Intl.DisplayNames([lang], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}
