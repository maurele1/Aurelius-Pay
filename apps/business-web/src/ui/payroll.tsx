'use client';

import { useState } from 'react';
import {
  type FundingRequest,
  formatMinor,
  newIdempotencyKey,
  parseAmount,
  type OrgRole,
  type PayrollBatch,
  type PayrollItem,
  type PayrollVersion,
} from '../api/client';
import { isAppError } from '../api/errors';
import { useI18n } from '../i18n';
import { useServices } from '../services';
import { Field, Notice, useErrorText } from './components';
import { StateView } from './state';
import { useOrgCurrency } from './use-org-currency';
import { useResource } from './use-resource';

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;

/** What each role may do here; the server checks it again on every request (spec ch. 4). */
export function payrollRights(role: OrgRole) {
  return {
    view: role === 'OWNER' || role === 'PAYROLL_PREPARER' || role === 'PAYROLL_APPROVER',
    prepare: role === 'OWNER' || role === 'PAYROLL_PREPARER',
    approve: role === 'OWNER' || role === 'PAYROLL_APPROVER',
    fund: role === 'OWNER',
  };
}

/** The error text, with the payroll reasons the API gives in details. */
function usePayrollErrorText() {
  const { t } = useI18n();
  const errorText = useErrorText();
  return (e: unknown) => {
    if (isAppError(e)) {
      if (e.details['reason'] === 'SECOND_APPROVER_REQUIRED') return t('payroll.secondPerson');
      if (e.details['reason'] === 'ALREADY_PAID') return t('payroll.alreadyPaid');
      if (e.code === 'PIN_INVALID') return t('payroll.pinInvalid');
      if (e.code === 'INSUFFICIENT_FUNDS') return t('payroll.insufficient');
      if (e.code === 'QUOTE_CHANGED') return t('payroll.changed');
      if (e.code === 'QUOTE_EXPIRED') return t('payroll.expired');
      if (e.code === 'BENEFICIARY_UNAVAILABLE') return t('payroll.beneficiaryUnavailable');
    }
    return errorText(e);
  };
}

/** A text the server produced (CSV) saved as a file; nothing in it is opened or evaluated. */
function saveText(text: string, filename: string) {
  if (typeof URL.createObjectURL !== 'function') return;
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/** The chosen file as text (UTF-8); the server checks the encoding again. */
function readText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsText(file, 'utf-8');
  });
}

// ---- Funding (SIMULATED bank) ------------------------------------------------------------

/**
 * Money for salaries comes in by bank transfer (spec ch. 8 "provisions"). The request gives the
 * reference to write on the transfer; nothing is credited until the bank confirms it.
 */
export function Funding({ orgId, canRequest }: { orgId: string; canRequest: boolean }) {
  const { t, lang } = useI18n();
  const { api } = useServices();
  const errorText = usePayrollErrorText();
  const currency = useOrgCurrency(orgId);
  const { res, reload } = useResource(() => api.fundingRequests(orgId), [api, orgId]);
  const [amount, setAmount] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const ask = async () => {
    setError(null);
    const value = currency ? parseAmount(amount, currency) : null;
    if (value === null) {
      setError(t('payroll.funding.invalid'));
      return;
    }
    setBusy(true);
    try {
      await api.requestFunding(orgId, value, newIdempotencyKey());
      setAmount('');
      reload();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card" data-testid="funding">
      <h2>{t('payroll.funding.title')}</h2>
      <p>{t('payroll.funding.help')}</p>
      {canRequest ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void ask();
          }}
        >
          {error ? <Notice tone="error">{error}</Notice> : null}
          <Field
            label={t('payroll.funding.amount')}
            name="funding-amount"
            value={amount}
            onChange={setAmount}
          />
          <button type="submit" disabled={busy || !currency} data-testid="funding-request">
            {t('payroll.funding.request')}
          </button>
        </form>
      ) : null}
      <StateView
        res={res}
        onRetry={reload}
        isEmpty={(d) => d.funding_requests.length === 0}
        emptyText={t('payroll.funding.none')}
      >
        {(d) => (
          <ul data-testid="funding-requests">
            {d.funding_requests.map((f) => (
              <FundingRow key={f.funding_request_id} f={f} lang={lang} />
            ))}
          </ul>
        )}
      </StateView>
    </section>
  );
}

function FundingRow({ f, lang }: { f: FundingRequest; lang: 'fr' | 'en' }) {
  const { t } = useI18n();
  return (
    <li>
      <strong>{formatMinor(f.amount_minor, f.currency, lang)}</strong> —{' '}
      {f.credited
        ? t('payroll.funding.credited')
        : t('payroll.funding.waiting', { reference: f.bank_transfer.transfer_reference })}
      <div>
        {t('payroll.funding.transfer', {
          beneficiary: f.bank_transfer.beneficiary,
          reference: f.bank_transfer.transfer_reference,
        })}
      </div>
      {f.simulation ? <span className="badge">{t('payroll.simulatedBank')}</span> : null}
    </li>
  );
}

// ---- Batches -----------------------------------------------------------------------------

/** The employer's payroll batches; one is opened at a time. */
export function PayrollBatches({ orgId, role }: { orgId: string; role: OrgRole }) {
  const { t, lang } = useI18n();
  const { api } = useServices();
  const errorText = usePayrollErrorText();
  const rights = payrollRights(role);
  const { res, reload } = useResource(() => api.payrollBatches(orgId), [api, orgId]);
  const [open, setOpen] = useState<string | null>(null);
  const [form, setForm] = useState({ period: '', label: '' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const create = async () => {
    setError(null);
    if (!PERIOD.test(form.period.trim())) {
      setError(t('payroll.batches.periodInvalid'));
      return;
    }
    setBusy(true);
    try {
      const label = form.label.trim();
      const batch = await api.createPayrollBatch(
        { organization_id: orgId, period: form.period.trim(), ...(label ? { label } : {}) },
        newIdempotencyKey(),
      );
      setForm({ period: '', label: '' });
      setOpen(batch.payroll_batch_id);
      reload();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const template = async () => {
    setError(null);
    try {
      saveText(await api.payrollTemplate(), 'modele-paie.csv');
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <section className="card" data-testid="payroll-batches">
      <h2>{t('payroll.batches.title')}</h2>
      <p>{t('payroll.batches.format')}</p>
      <button
        type="button"
        className="secondary"
        data-testid="payroll-template"
        onClick={() => void template()}
      >
        {t('payroll.batches.template')}
      </button>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {rights.prepare ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <h3>{t('payroll.batches.new')}</h3>
          <Field
            label={t('payroll.batches.period')}
            name="batch-period"
            value={form.period}
            onChange={(v) => setForm({ ...form, period: v })}
          />
          <Field
            label={t('payroll.batches.label')}
            name="batch-label"
            value={form.label}
            onChange={(v) => setForm({ ...form, label: v })}
          />
          <button type="submit" disabled={busy} data-testid="batch-create">
            {t('payroll.batches.create')}
          </button>
        </form>
      ) : null}
      <StateView
        res={res}
        onRetry={reload}
        isEmpty={(d) => d.payroll_batches.length === 0}
        emptyText={t('payroll.batches.none')}
      >
        {(d) => (
          <ul data-testid="batches">
            {d.payroll_batches.map((b) => (
              <li key={b.payroll_batch_id}>
                <button
                  type="button"
                  className="link"
                  data-testid={`batch-${b.payroll_batch_id}`}
                  onClick={() => setOpen(open === b.payroll_batch_id ? null : b.payroll_batch_id)}
                >
                  {b.label ?? t('payroll.batches.of', { period: b.period })}
                </button>{' '}
                —{' '}
                {b.version
                  ? t(`payroll.version.status.${b.version.status}`)
                  : t('payroll.batches.noFile')}
                {b.version?.total_net_minor
                  ? ` — ${formatMinor(b.version.total_net_minor, b.currency, lang)}`
                  : null}
                {open === b.payroll_batch_id ? (
                  <BatchView batchId={b.payroll_batch_id} role={role} onChanged={reload} />
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </StateView>
    </section>
  );
}

/**
 * One batch: upload a file (a new version), check it, see every error before anything is paid,
 * approve exactly what is shown, then pay line by line.
 */
export function BatchView({
  batchId,
  role,
  onChanged,
}: {
  batchId: string;
  role: OrgRole;
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const { api } = useServices();
  const errorText = usePayrollErrorText();
  const rights = payrollRights(role);
  const batch = useResource(() => api.payrollBatch(batchId), [api, batchId]);
  const lines = useResource(() => api.payrollItems(batchId), [api, batchId]);
  const [error, setError] = useState<string | null>(null);
  const [fileErrors, setFileErrors] = useState<FileErrors | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = () => {
    batch.reload();
    lines.reload();
    onChanged();
  };

  const act = async (action: () => Promise<unknown>) => {
    setError(null);
    setFileErrors(null);
    setBusy(true);
    try {
      await action();
      refresh();
    } catch (e) {
      const fe = fileErrorsOf(e);
      if (fe) setFileErrors(fe);
      else setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const upload = (file: File) =>
    act(async () => api.uploadPayroll(batchId, await readText(file), newIdempotencyKey()));

  const exportCsv = async (b: PayrollBatch) => {
    setError(null);
    try {
      const n = b.version?.version_no ?? 0;
      saveText(await api.payrollExport(batchId), `paie-${b.period}-v${n}.csv`);
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <div className="card" data-testid="batch-view">
      {error ? <Notice tone="error">{error}</Notice> : null}
      {fileErrors ? <FileErrorList errors={fileErrors} /> : null}
      <StateView res={batch.res} onRetry={batch.reload}>
        {(b) => (
          <>
            <VersionSummary batch={b} />
            {rights.prepare && b.version?.status !== 'SUPERSEDED' ? (
              <label className="field">
                <span>{b.version ? t('payroll.upload.replace') : t('payroll.upload.first')}</span>
                <input
                  type="file"
                  accept=".csv,text/csv"
                  data-testid="payroll-file"
                  disabled={busy}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (file) void upload(file);
                  }}
                />
              </label>
            ) : null}
            {rights.prepare && b.version?.status === 'DRAFT' ? (
              <button
                type="button"
                disabled={busy}
                data-testid="payroll-validate"
                onClick={() => void act(() => api.validatePayroll(batchId))}
              >
                {t('payroll.version.validate')}
              </button>
            ) : null}
            {b.version?.status === 'VALIDATED' && b.version.prepared_by_me && rights.approve ? (
              <Notice>{t('payroll.version.otherApprover')}</Notice>
            ) : null}
            {b.version?.can_approve && b.version.content_hash ? (
              <button
                type="button"
                disabled={busy}
                data-testid="payroll-approve"
                onClick={() =>
                  void act(() =>
                    api.approvePayroll(batchId, {
                      version_no: b.version!.version_no,
                      content_hash: b.version!.content_hash!,
                    }),
                  )
                }
              >
                {t('payroll.version.approve')}
              </button>
            ) : null}
            {b.version ? (
              <button
                type="button"
                className="secondary"
                data-testid="payroll-export"
                onClick={() => void exportCsv(b)}
              >
                {t('payroll.version.export')}
              </button>
            ) : null}
          </>
        )}
      </StateView>
      <StateView
        res={lines.res}
        onRetry={lines.reload}
        isEmpty={(d) => d.items.length === 0}
        emptyText={t('payroll.lines.none')}
      >
        {(d) => <Lines items={d.items} onPaid={refresh} />}
      </StateView>
    </div>
  );
}

function VersionSummary({ batch }: { batch: PayrollBatch }) {
  const { t, lang } = useI18n();
  const v: PayrollVersion | null = batch.version;
  const money = (m: string | null) => (m === null ? '—' : formatMinor(m, batch.currency, lang));
  if (!v) return <p>{t('payroll.batches.noFile')}</p>;
  return (
    <div data-testid="version-summary">
      <div>
        {t('payroll.version.title', { n: v.version_no })} —{' '}
        <strong>{t(`payroll.version.status.${v.status}`)}</strong>
      </div>
      <div>{t('payroll.version.lines', { n: v.line_count })}</div>
      {v.checked ? (
        <>
          {v.error_count ? (
            <Notice tone="error">{t('payroll.version.errors', { n: v.error_count })}</Notice>
          ) : null}
          <div>{t('payroll.version.totalNet', { amount: money(v.total_net_minor) })}</div>
          <div data-testid="total-debit">
            {t('payroll.version.totalDebit', { amount: money(v.total_debit_minor) })}
          </div>
          {v.status === 'APPROVED' ? (
            <div>
              {t('payroll.version.progress', {
                paid: v.counts.paid,
                pending: v.counts.pending,
                failed: v.counts.failed,
                skipped: v.counts.skipped,
              })}
            </div>
          ) : null}
          {v.funds_sufficient === false ? (
            <Notice tone="error">
              {t('payroll.version.fundsShort', { amount: money(v.remaining_debit_minor) })}
            </Notice>
          ) : null}
        </>
      ) : (
        <Notice>{t('payroll.version.notChecked')}</Notice>
      )}
      {v.simulation ? <span className="badge">{t('payroll.simulatedPricing')}</span> : null}
    </div>
  );
}

function Lines({ items, onPaid }: { items: PayrollItem[]; onPaid: () => void }) {
  const { t, lang } = useI18n();
  const money = (m: string | null, c: string) => (m === null ? '—' : formatMinor(m, c, lang));
  return (
    <table data-testid="payroll-lines">
      <thead>
        <tr>
          <th>{t('payroll.lines.reference')}</th>
          <th>{t('payroll.lines.employee')}</th>
          <th>{t('payroll.lines.net')}</th>
          <th>{t('payroll.lines.feeTax')}</th>
          <th>{t('payroll.lines.total')}</th>
          <th>{t('payroll.lines.status')}</th>
        </tr>
      </thead>
      <tbody>
        {items.map((i) => (
          <tr key={i.payroll_item_id} data-testid={`line-${i.line_reference}`}>
            <td>{i.line_reference}</td>
            <td>
              {i.holder_display_name ?? '—'}
              <div>
                <code>{i.account_number}</code>
              </div>
            </td>
            <td>{money(i.net_minor, i.currency)}</td>
            <td>
              {money(i.fee_minor, i.currency)} / {money(i.tax_total_minor, i.currency)}
            </td>
            <td>{money(i.total_debit_minor, i.currency)}</td>
            <td>
              {i.errors.length ? (
                <ul className="errors">
                  {i.errors.map((code) => (
                    <li key={code}>{t(`payroll.lineErrors.${code}`)}</li>
                  ))}
                </ul>
              ) : (
                <>
                  {t(`payroll.lines.statuses.${i.status}`)}
                  {i.status_reason ? <div>{reasonText(t, i.status_reason)}</div> : null}
                </>
              )}
              {i.can_pay ? <PayLine item={i} onDone={onPaid} /> : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function reasonText(t: (k: string) => string, reason: string) {
  const text = t(`payroll.reasons.${reason}`);
  return text === `payroll.reasons.${reason}` ? reason : text;
}

/**
 * Pays one line: the approver's own PIN, then the passkey of this computer. The PIN stays in this
 * component's state only until it is sent, and is cleared whatever the answer.
 */
export function PayLine({ item, onDone }: { item: PayrollItem; onDone: () => void }) {
  const { t } = useI18n();
  const { api, passkey } = useServices();
  const errorText = usePayrollErrorText();
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const pay = async () => {
    setError(null);
    const entered = pin;
    setPin('');
    if (!/^\d{6}$/.test(entered)) {
      setError(t('payroll.pinFormat'));
      return;
    }
    setBusy(true);
    try {
      const proof = await api.verifyPayrollPin(item.payroll_item_id, entered);
      const assertion = await passkey.get(proof.options);
      await api.authorizePayrollItem(
        item.payroll_item_id,
        {
          item_hash: proof.item_hash,
          challenge_id: proof.challenge_id,
          pin_verification_token: proof.pin_verification_token,
          device_assertion: assertion,
        },
        newIdempotencyKey(),
      );
      onDone();
    } catch (e) {
      setError(errorText(e));
      // A refused line (closed account, changed price) shows its new status and reason.
      if (isAppError(e) && e.code !== 'PIN_INVALID') onDone();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void pay();
      }}
    >
      {error ? <Notice tone="error">{error}</Notice> : null}
      <label className="field">
        <span>{t('payroll.pin')}</span>
        <input
          name={`pin-${item.payroll_item_id}`}
          type="password"
          inputMode="numeric"
          autoComplete="off"
          maxLength={6}
          value={pin}
          onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
        />
      </label>
      <button type="submit" disabled={busy} data-testid={`pay-${item.line_reference}`}>
        {t('payroll.pay')}
      </button>
    </form>
  );
}

// ---- A refused file ----------------------------------------------------------------------

interface FileErrors {
  fileError: string | null;
  lines: { line: number; errors: string[] }[];
}

/** The errors of a refused file, as the API gives them in details (spec ch. 8, 18). */
function fileErrorsOf(e: unknown): FileErrors | null {
  if (!isAppError(e) || e.code !== 'VALIDATION_FAILED') return null;
  const fileError = typeof e.details['file_error'] === 'string' ? e.details['file_error'] : null;
  const lines = Array.isArray(e.details['lines'])
    ? (e.details['lines'] as { line: number; errors: string[] }[])
    : [];
  return fileError || lines.length ? { fileError, lines } : null;
}

function FileErrorList({ errors }: { errors: FileErrors }) {
  const { t } = useI18n();
  return (
    <div role="alert" className="notice error" data-testid="file-errors">
      <strong>{t('payroll.upload.refused')}</strong>
      {errors.fileError ? <div>{t(`payroll.fileErrors.${errors.fileError}`)}</div> : null}
      <ul>
        {errors.lines.map((l) => (
          <li key={l.line}>
            {t('payroll.upload.line', { n: l.line })}{' '}
            {l.errors.map((c) => t(`payroll.lineErrors.${c}`)).join(' · ')}
          </li>
        ))}
      </ul>
    </div>
  );
}
