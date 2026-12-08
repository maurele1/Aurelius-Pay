'use client';

import QRCode from 'qrcode';
import { useEffect, useState } from 'react';
import {
  type BusinessInvoice,
  type Collection,
  formatMinor,
  type MerchantLocation,
  newIdempotencyKey,
  parseAmount,
  type PaymentRequest,
} from '../api/client';
import { useI18n } from '../i18n';
import { useServices } from '../services';
import { Field, Notice, useErrorText } from './components';
import { RefundAction, RefundsList } from './refunds';
import { StateView } from './state';
import { useOrgCurrency } from './use-org-currency';
import { useResource } from './use-resource';

/** A QR drawn from a pay URI as SVG text: no canvas, no network, nothing but the URI inside. */
export function QrImage({ uri, label }: { uri: string; label: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    QRCode.toString(uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }).then(
      (svg) => live && setSrc(`data:image/svg+xml;utf8,${encodeURIComponent(svg)}`),
      () => live && setSrc(null),
    );
    return () => {
      live = false;
    };
  }, [uri]);
  return (
    <figure className="qr">
      {src ? <img src={src} alt={label} width={180} height={180} /> : null}
      <figcaption>
        <code data-testid="qr-uri">{uri}</code>
      </figcaption>
    </figure>
  );
}

/**
 * The till of one organization (spec ch. 8, 9): the static QR of a location, a payment request for
 * an exact amount with its signed link, what is still expected and what was received. The server
 * scopes every list to the caller's role and location; this view only shows what comes back.
 */
export function Till({ orgId }: { orgId: string }) {
  const { t } = useI18n();
  const { api } = useServices();
  const { res, reload } = useResource(() => api.locations(orgId), [api, orgId]);
  const [chosen, setChosen] = useState<string>('');
  return (
    <section className="card" data-testid="till">
      <h2>{t('till.title')}</h2>
      <StateView
        res={res}
        onRetry={reload}
        isEmpty={(d) => selling(d.locations).length === 0}
        emptyText={t('till.noSalesLocation')}
      >
        {(d) => {
          const locations = selling(d.locations);
          const location = locations.find((l) => l.location_id === chosen) ?? locations[0]!;
          return (
            <>
              {locations.length > 1 ? (
                <label className="field">
                  <span>{t('till.location')}</span>
                  <select
                    data-testid="till-location"
                    value={location.location_id}
                    onChange={(e) => setChosen(e.target.value)}
                  >
                    {locations.map((l) => (
                      <option key={l.location_id} value={l.location_id}>
                        {l.name}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <div>{t('till.at', { name: location.name })}</div>
              )}
              <TillAt key={location.location_id} orgId={orgId} location={location} />
            </>
          );
        }}
      </StateView>
    </section>
  );
}

const selling = (ls: MerchantLocation[]) =>
  ls.filter((l) => l.status === 'ACTIVE' && l.services.includes('SALES'));

function TillAt({ orgId, location }: { orgId: string; location: MerchantLocation }) {
  const { t } = useI18n();
  const { api } = useServices();
  const id = location.location_id;
  const invoices = useResource(() => api.invoices(orgId, { location_id: id }), [api, orgId, id]);
  const collections = useResource(
    () => api.collections(orgId, { location_id: id }),
    [api, orgId, id],
  );
  // Bumped after a refund so the refunds list reloads with the collections.
  const [refunds, setRefunds] = useState(0);
  const refresh = () => {
    invoices.reload();
    collections.reload();
    setRefunds((n) => n + 1);
  };
  return (
    <>
      <h3>{t('till.staticQr')}</h3>
      <p>{t('till.staticQrHelp')}</p>
      {location.qr_uri ? <QrImage uri={location.qr_uri} label={t('till.staticQr')} /> : null}
      <NewRequest orgId={orgId} locationId={id} onCreated={invoices.reload} />
      <div>
        <button type="button" className="secondary" data-testid="till-refresh" onClick={refresh}>
          {t('till.refresh')}
        </button>
      </div>
      <h3>{t('till.expected')}</h3>
      <StateView
        res={invoices.res}
        onRetry={invoices.reload}
        isEmpty={(d) => d.invoices.filter((i) => i.payable).length === 0}
        emptyText={t('till.noExpected')}
      >
        {(d) => <Expected invoices={d.invoices.filter((i) => i.payable)} />}
      </StateView>
      <h3>{t('till.received')}</h3>
      <StateView
        res={collections.res}
        onRetry={collections.reload}
        isEmpty={(d) => d.collections.length === 0}
        emptyText={t('till.noReceived')}
      >
        {(d) => <Received collections={d.collections} onChanged={refresh} />}
      </StateView>
      <RefundsList orgId={orgId} version={refunds} />
    </>
  );
}

function NewRequest({
  orgId,
  locationId,
  onCreated,
}: {
  orgId: string;
  locationId: string;
  onCreated: () => void;
}) {
  const { t, lang } = useI18n();
  const { api } = useServices();
  const errorText = useErrorText();
  const currency = useOrgCurrency(orgId);
  const [form, setForm] = useState({ amount: '', label: '', partial: false });
  // One key per intent: kept on a retry of the same form, renewed once the form changes.
  const [key, setKey] = useState(newIdempotencyKey);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<PaymentRequest | null>(null);
  const [busy, setBusy] = useState(false);

  const edit = (patch: Partial<typeof form>) => {
    setForm({ ...form, ...patch });
    setKey(newIdempotencyKey());
  };

  const submit = async () => {
    setError(null);
    const amount = currency ? parseAmount(form.amount, currency) : null;
    if (!currency || amount === null || form.label.trim() === '') {
      setError(t('till.invalid'));
      return;
    }
    setBusy(true);
    try {
      const out = await api.createPaymentRequest(
        {
          organization_id: orgId,
          location_id: locationId,
          amount_minor: amount,
          currency,
          label: form.label.trim(),
          allow_partial: form.partial,
        },
        key,
      );
      setCreated(out);
      setForm({ amount: '', label: '', partial: false });
      setKey(newIdempotencyKey());
      onCreated();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const time = (iso: string) =>
    new Date(iso).toLocaleString(lang === 'fr' ? 'fr-FR' : 'en-GB', {
      dateStyle: 'short',
      timeStyle: 'short',
    });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <h3>{t('till.newRequest')}</h3>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Field
        label={t('till.amount')}
        name="request-amount"
        value={form.amount}
        onChange={(v) => edit({ amount: v })}
      />
      <Field
        label={t('till.label')}
        name="request-label"
        value={form.label}
        onChange={(v) => edit({ label: v })}
      />
      <label>
        <input
          type="checkbox"
          checked={form.partial}
          onChange={(e) => edit({ partial: e.target.checked })}
        />{' '}
        {t('till.allowPartial')}
      </label>
      <div>
        <button type="submit" disabled={busy || !currency} data-testid="create-request">
          {t('till.create')}
        </button>
      </div>
      {created ? (
        <div data-testid="created-request">
          <Notice>
            {t('till.created', {
              amount: formatMinor(created.amount_minor, created.currency, lang),
              reference: created.reference,
              time: time(created.payment_link.expires_at),
            })}
          </Notice>
          <QrImage uri={created.payment_link.uri} label={t('till.requestQr')} />
          <p>{t('till.linkHelp')}</p>
        </div>
      ) : null}
    </form>
  );
}

function Expected({ invoices }: { invoices: BusinessInvoice[] }) {
  const { t, lang } = useI18n();
  return (
    <table data-testid="expected">
      <tbody>
        {invoices.map((i) => (
          <tr key={i.invoice_id}>
            <td>{i.reference}</td>
            <td>{i.label}</td>
            <td>{formatMinor(i.amount_minor, i.currency, lang)}</td>
            <td>
              {i.status === 'PARTIALLY_PAID'
                ? t('till.remaining', {
                    amount: formatMinor(i.remaining_minor, i.currency, lang),
                  })
                : t('till.open')}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Received({
  collections,
  onChanged,
}: {
  collections: Collection[];
  onChanged: () => void;
}) {
  const { t, lang } = useI18n();
  const time = (iso: string) =>
    new Date(iso).toLocaleString(lang === 'fr' ? 'fr-FR' : 'en-GB', {
      dateStyle: 'short',
      timeStyle: 'short',
    });
  return (
    <table data-testid="received">
      <tbody>
        {collections.map((c) => (
          <tr key={c.payment_reference}>
            <td>{time(c.completed_at)}</td>
            <td>{formatMinor(c.amount_minor, c.currency, lang)}</td>
            <td>{c.payer.display_name ?? c.payer.account_number_masked}</td>
            <td>{c.invoice_reference ?? t('till.noReference')}</td>
            <td>{t(`till.confirmation.${c.biller_confirmation}`)}</td>
            <td>
              {c.refunded_minor !== '0'
                ? t('refunds.refunded', { amount: formatMinor(c.refunded_minor, c.currency, lang) })
                : null}
            </td>
            <td>
              <RefundAction collection={c} onChanged={onChanged} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
