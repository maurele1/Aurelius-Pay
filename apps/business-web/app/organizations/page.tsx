'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { countryName, newIdempotencyKey } from '../../src/api/client';
import { useI18n } from '../../src/i18n';
import { useServices } from '../../src/services';
import { Field, Notice, Page, useErrorText, useStepUp } from '../../src/ui/components';
import { StateView } from '../../src/ui/state';
import { useResource } from '../../src/ui/use-resource';

const EMPTY = { legal_name: '', trade_name: '', registration_number: '', address: '' };

export default function OrganizationsPage() {
  const { t, lang } = useI18n();
  const { api } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const stepUp = useStepUp();
  const { res, reload } = useResource(() => api.organizations(), [api]);
  // Where an organization can be opened comes from the server (ADR-0026).
  const countries = useResource(() => api.countries(), [api]);
  const open = countries.res.state === 'ready' ? countries.res.data.countries : [];
  const [chosen, setChosen] = useState<string | null>(null);
  const country = chosen ?? (open.length === 1 ? open[0]!.code : null);
  const [form, setForm] = useState(EMPTY);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // One key per creation intent, kept while retrying the same form, renewed after success.
  const key = useRef(newIdempotencyKey());

  const create = async () => {
    if (!country) {
      setError(t('orgs.countryRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const body: Record<string, string> = {
        legal_name: form.legal_name,
        registration_number: form.registration_number,
        address: form.address,
        country,
      };
      if (form.trade_name.trim()) body['trade_name'] = form.trade_name;
      const org = await stepUp(() => api.createOrganization(body, key.current));
      key.current = newIdempotencyKey();
      setForm(EMPTY);
      router.push(`/organizations/${org.organization_id}`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const set = (k: keyof typeof EMPTY) => (v: string) => setForm((f) => ({ ...f, [k]: v }));

  return (
    <Page title={t('orgs.title')}>
      <StateView
        res={res}
        onRetry={reload}
        isEmpty={(d) => d.organizations.length === 0}
        emptyText={t('orgs.empty')}
      >
        {(d) => (
          <ul>
            {d.organizations.map((o) => (
              <li key={o.organization_id} className="card">
                <strong>{o.trade_name ?? o.legal_name}</strong>{' '}
                {o.kyb_simulation ? <span className="badge">{t('orgs.kybSimulation')}</span> : null}
                <div>{t('orgs.role', { role: t(`roles.${o.my_role}`) })}</div>
                <Link href={`/organizations/${o.organization_id}`}>{t('orgs.open')}</Link>
              </li>
            ))}
          </ul>
        )}
      </StateView>

      <section className="card">
        <h2>{t('orgs.create')}</h2>
        {error ? <Notice tone="error">{error}</Notice> : null}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <Field
            label={t('orgs.legalName')}
            name="legal_name"
            value={form.legal_name}
            onChange={set('legal_name')}
          />
          <Field
            label={t('orgs.tradeName')}
            name="trade_name"
            value={form.trade_name}
            onChange={set('trade_name')}
          />
          <Field
            label={t('orgs.registrationNumber')}
            name="registration_number"
            value={form.registration_number}
            onChange={set('registration_number')}
          />
          <Field
            label={t('orgs.address')}
            name="address"
            value={form.address}
            onChange={set('address')}
          />
          <label>
            {t('orgs.country')}{' '}
            <select
              name="country"
              value={country ?? ''}
              onChange={(e) => setChosen(e.target.value || null)}
            >
              {open.length !== 1 ? <option value="">—</option> : null}
              {open.map((c) => (
                <option key={c.code} value={c.code}>
                  {countryName(c.code, lang)}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" disabled={busy || !country}>
            {t('orgs.submit')}
          </button>
        </form>
      </section>
    </Page>
  );
}
