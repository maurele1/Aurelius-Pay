'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import {
  type Balance,
  formatMinor,
  type MerchantLocation,
  type Organization,
  type OrgRole,
} from '../../../src/api/client';
import { useI18n } from '../../../src/i18n';
import { useServices } from '../../../src/services';
import { Field, Notice, Page, useErrorText, useStepUp } from '../../../src/ui/components';
import { payrollRights } from '../../../src/ui/payroll';
import { StateView } from '../../../src/ui/state';
import { ApCodePoster } from '../../../src/ui/poster';
import { Till } from '../../../src/ui/till';
import { useResource } from '../../../src/ui/use-resource';

/**
 * One organization: what the caller's role allows, nothing more. The server decides; the page
 * only leaves out the sections a role cannot use.
 */
export default function OrganizationPage() {
  const { id } = useParams<{ id: string }>();
  const { t } = useI18n();
  const { api } = useServices();
  const { res, reload } = useResource(() => api.organization(id), [api, id]);
  return (
    <Page title={t('org.overview')}>
      <StateView res={res} onRetry={reload}>
        {(org) => <OrganizationView org={org} />}
      </StateView>
    </Page>
  );
}

function OrganizationView({ org }: { org: Organization }) {
  const { t } = useI18n();
  const manager = org.my_role === 'OWNER' || org.my_role === 'MANAGER';
  // Payroll roles see the profile and the payroll only, never the sales side (spec ch. 4).
  const sales = manager || org.my_role === 'CASHIER';
  const payroll = payrollRights(org.my_role).view;
  return (
    <>
      <section className="card">
        <h2>{org.trade_name ?? org.legal_name}</h2>
        <div>{t('org.status', { status: t(`status.${org.status}`) })}</div>
        <div>{t('orgs.role', { role: t(`roles.${org.my_role}`) })}</div>
        {org.kyb_simulation ? <span className="badge">{t('orgs.kybSimulation')}</span> : null}
        {org.account ? (
          <AccountView orgId={org.organization_id} number={org.account.account_number_display} />
        ) : null}
      </section>
      {payroll ? (
        <section className="card">
          <h2>{t('payroll.title')}</h2>
          <p>{t('payroll.intro')}</p>
          <Link href={`/organizations/${org.organization_id}/payroll`} data-testid="payroll-link">
            {t('payroll.open')}
          </Link>
        </section>
      ) : null}
      {org.status === 'ACTIVE' &&
      org.account?.account_number &&
      org.account.account_number_display ? (
        <ApCodePoster
          name={org.trade_name ?? org.legal_name}
          accountNumber={org.account.account_number}
          display={org.account.account_number_display}
        />
      ) : null}
      {sales && org.status === 'ACTIVE' ? <Till orgId={org.organization_id} /> : null}
      {sales ? <Locations orgId={org.organization_id} canManage={manager} /> : null}
      {manager ? <Members orgId={org.organization_id} myRole={org.my_role} /> : null}
    </>
  );
}

function AccountView({ orgId, number }: { orgId: string; number: string | null }) {
  const { t, lang } = useI18n();
  const { api } = useServices();
  const { res, reload } = useResource(() => api.balance(orgId), [api, orgId]);
  return (
    <div>
      <h3>{t('org.account')}</h3>
      <div data-testid="account-number">{number}</div>
      <StateView res={res} onRetry={reload}>
        {(b: Balance) => (
          <>
            <div data-testid="balance">
              {t('org.balance', { amount: formatMinor(b.available_minor, b.currency, lang) })}
            </div>
            <div>{t('org.held', { amount: formatMinor(b.held_minor, b.currency, lang) })}</div>
          </>
        )}
      </StateView>
    </div>
  );
}

function Locations({ orgId, canManage }: { orgId: string; canManage: boolean }) {
  const { t } = useI18n();
  const { api } = useServices();
  const errorText = useErrorText();
  const { res, reload } = useResource(() => api.locations(orgId), [api, orgId]);
  const [form, setForm] = useState({
    name: '',
    address: '',
    city: '',
    sales: true,
    invoices: false,
  });
  const [error, setError] = useState<string | null>(null);

  const add = async () => {
    setError(null);
    try {
      const services = [form.sales ? 'SALES' : null, form.invoices ? 'INVOICES' : null].filter(
        (s): s is string => s !== null,
      );
      await api.createLocation(orgId, {
        name: form.name,
        address: form.address,
        city: form.city,
        services,
      });
      setForm({ name: '', address: '', city: '', sales: true, invoices: false });
      reload();
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <section className="card">
      <h2>{t('org.locations')}</h2>
      <StateView
        res={res}
        onRetry={reload}
        isEmpty={(d) => d.locations.length === 0}
        emptyText={t('org.noLocations')}
      >
        {(d) => (
          <ul>
            {d.locations.map((l) => (
              <LocationItem key={l.location_id} orgId={orgId} location={l} canManage={canManage} />
            ))}
          </ul>
        )}
      </StateView>
      {canManage ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <h3>{t('org.addLocation')}</h3>
          {error ? <Notice tone="error">{error}</Notice> : null}
          <Field
            label={t('org.name')}
            name="name"
            value={form.name}
            onChange={(v) => setForm({ ...form, name: v })}
          />
          <Field
            label={t('org.address')}
            name="address"
            value={form.address}
            onChange={(v) => setForm({ ...form, address: v })}
          />
          <Field
            label={t('org.city')}
            name="city"
            value={form.city}
            onChange={(v) => setForm({ ...form, city: v })}
          />
          <label>
            <input
              type="checkbox"
              checked={form.sales}
              onChange={(e) => setForm({ ...form, sales: e.target.checked })}
            />{' '}
            {t('org.sales')}
          </label>{' '}
          <label>
            <input
              type="checkbox"
              checked={form.invoices}
              onChange={(e) => setForm({ ...form, invoices: e.target.checked })}
            />{' '}
            {t('org.invoices')}
          </label>
          <div>
            <button type="submit">{t('org.addLocation')}</button>
          </div>
        </form>
      ) : null}
    </section>
  );
}

function LocationItem({
  orgId,
  location,
  canManage,
}: {
  orgId: string;
  location: MerchantLocation;
  canManage: boolean;
}) {
  const { t } = useI18n();
  const { api } = useServices();
  const errorText = useErrorText();
  const { res, reload } = useResource(
    () => api.tills(orgId, location.location_id),
    [api, orgId, location.location_id],
  );
  const [label, setLabel] = useState('');
  const [error, setError] = useState<string | null>(null);
  const add = async () => {
    setError(null);
    try {
      await api.createTill(orgId, location.location_id, label);
      setLabel('');
      reload();
    } catch (e) {
      setError(errorText(e));
    }
  };
  return (
    <li>
      <strong>{location.name}</strong> — {location.city}
      <div>{t('org.tills')}</div>
      <StateView
        res={res}
        onRetry={reload}
        isEmpty={(d) => d.tills.length === 0}
        emptyText={t('org.noTills')}
      >
        {(d) => (
          <ul>
            {d.tills.map((till) => (
              <li key={till.till_id}>{till.label}</li>
            ))}
          </ul>
        )}
      </StateView>
      {canManage ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          {error ? <Notice tone="error">{error}</Notice> : null}
          <Field
            label={t('org.tillLabel')}
            name={`till-${location.location_id}`}
            value={label}
            onChange={setLabel}
          />
          <button type="submit" className="secondary">
            {t('org.addTill')}
          </button>
        </form>
      ) : null}
    </li>
  );
}

function Members({ orgId, myRole }: { orgId: string; myRole: OrgRole }) {
  const { t, lang } = useI18n();
  const { api } = useServices();
  const errorText = useErrorText();
  const stepUp = useStepUp();
  const { res, reload } = useResource(() => api.members(orgId), [api, orgId]);
  const locations = useResource(() => api.locations(orgId), [api, orgId]);
  const roles: OrgRole[] =
    myRole === 'OWNER'
      ? ['CASHIER', 'MANAGER', 'OWNER', 'PAYROLL_PREPARER', 'PAYROLL_APPROVER']
      : ['CASHIER'];
  const [form, setForm] = useState<{ number: string; role: OrgRole; location: string }>({
    number: '',
    role: 'CASHIER',
    location: '',
  });
  const [error, setError] = useState<string | null>(null);

  const add = async () => {
    setError(null);
    try {
      await stepUp(() =>
        api.grant(orgId, {
          account_number: form.number,
          role: form.role,
          ...(form.role === 'CASHIER' && form.location ? { location_id: form.location } : {}),
        }),
      );
      setForm({ number: '', role: 'CASHIER', location: '' });
      reload();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const revoke = async (membershipId: string) => {
    setError(null);
    try {
      await stepUp(() => api.revoke(orgId, membershipId, t('org.revokeReason')));
      reload();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const date = (iso: string) => new Date(iso).toLocaleDateString(lang === 'fr' ? 'fr-FR' : 'en-GB');

  return (
    <section className="card">
      <h2>{t('org.members')}</h2>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <StateView res={res} onRetry={reload}>
        {(d) => (
          <table>
            <tbody>
              {d.members.map((m) => (
                <tr key={m.membership_id}>
                  <td>
                    {m.display_name} {m.is_me ? `(${t('org.you')})` : null}
                  </td>
                  <td>{t(`roles.${m.role}`)}</td>
                  <td>{t('org.since', { date: date(m.granted_at) })}</td>
                  <td>
                    {roles.includes(m.role) ? (
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => void revoke(m.membership_id)}
                      >
                        {t('org.revoke')}
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </StateView>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <h3>{t('org.addMember')}</h3>
        <Field
          label={t('org.memberNumber')}
          name="member"
          value={form.number}
          onChange={(v) => setForm({ ...form, number: v })}
        />
        <label className="field">
          <span>{t('org.memberRole')}</span>
          <select
            value={form.role}
            onChange={(e) => setForm({ ...form, role: e.target.value as OrgRole })}
          >
            {roles.map((r) => (
              <option key={r} value={r}>
                {t(`roles.${r}`)}
              </option>
            ))}
          </select>
        </label>
        {form.role === 'CASHIER' && locations.res.state === 'ready' ? (
          <label className="field">
            <span>{t('org.memberLocation')}</span>
            <select
              value={form.location}
              onChange={(e) => setForm({ ...form, location: e.target.value })}
            >
              <option value="">—</option>
              {locations.res.data.locations.map((l) => (
                <option key={l.location_id} value={l.location_id}>
                  {l.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <button type="submit">{t('org.addMember')}</button>
      </form>
    </section>
  );
}
