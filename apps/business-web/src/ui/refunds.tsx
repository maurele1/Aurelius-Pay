'use client';

import { useState } from 'react';
import {
  type Collection,
  formatMinor,
  newIdempotencyKey,
  parseAmount,
  type RefundOrder,
  type RefundQuote,
} from '../api/client';
import { isAppError } from '../api/errors';
import { useI18n } from '../i18n';
import { useServices } from '../services';
import { Field, Notice, useErrorText } from './components';
import { StateView } from './state';
import { useResource } from './use-resource';

/** The error text, with the refund-specific reasons the API gives in details. */
function useRefundErrorText(currency: string) {
  const { t, lang } = useI18n();
  const errorText = useErrorText();
  return (e: unknown) => {
    if (isAppError(e)) {
      if (e.details['reason'] === 'SECOND_APPROVER_REQUIRED') return t('refunds.secondApprover');
      if (typeof e.details['refundable_minor'] === 'string') {
        return t('refunds.beyond', {
          amount: formatMinor(e.details['refundable_minor'], currency, lang),
        });
      }
      if (e.code === 'PIN_INVALID') return t('refunds.pinInvalid');
      if (e.code === 'INSUFFICIENT_FUNDS') return t('refunds.insufficient');
    }
    return errorText(e);
  };
}

/**
 * Approves one refund: the approver's own PIN, then the passkey of this computer. The PIN stays in
 * this component's state only until it is sent, and is cleared whatever the answer.
 */
export function ApproveRefund({
  refund,
  onDone,
}: {
  refund: RefundOrder;
  onDone: (r: RefundOrder) => void;
}) {
  const { t } = useI18n();
  const { api, passkey } = useServices();
  const errorText = useRefundErrorText(refund.currency);
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const approve = async () => {
    setError(null);
    const entered = pin;
    setPin('');
    if (!/^\d{6}$/.test(entered)) {
      setError(t('refunds.pinFormat'));
      return;
    }
    setBusy(true);
    try {
      const proof = await api.verifyRefundPin(refund.refund_order_id, entered);
      const assertion = await passkey.get(proof.options);
      const done = await api.authorizeRefund(
        refund.refund_order_id,
        {
          quote_hash: proof.quote_hash,
          challenge_id: proof.challenge_id,
          pin_verification_token: proof.pin_verification_token,
          device_assertion: assertion,
        },
        newIdempotencyKey(),
      );
      onDone(done);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void approve();
      }}
    >
      {error ? <Notice tone="error">{error}</Notice> : null}
      <label className="field">
        <span>{t('refunds.pin')}</span>
        <input
          name={`pin-${refund.refund_order_id}`}
          type="password"
          inputMode="numeric"
          autoComplete="off"
          maxLength={6}
          value={pin}
          onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
        />
      </label>
      <button type="submit" disabled={busy} data-testid={`approve-${refund.refund_order_id}`}>
        {t('refunds.approve')}
      </button>
    </form>
  );
}

/** What a refund returns, and what it does not (TC-E05). */
function Summary({ r }: { r: RefundQuote | RefundOrder }) {
  const { t, lang } = useI18n();
  const money = (m: string) => formatMinor(m, r.currency, lang);
  return (
    <div data-testid="refund-summary">
      <div>
        {t('refunds.to', {
          name: r.recipient.display_name ?? r.recipient.account_number_masked,
          number: r.recipient.account_number_masked,
        })}
      </div>
      <div>{t('refunds.amount', { amount: money(r.principal_minor) })}</div>
      <div>
        {t('refunds.notRefunded', {
          fee: money(r.not_refunded.fee_minor),
          tax: money(r.not_refunded.tax_total_minor),
        })}
      </div>
      {r.requires_second_approver ? <Notice>{t('refunds.needsSecond')}</Notice> : null}
      {r.simulation ? <span className="badge">{t('refunds.simulation')}</span> : null}
    </div>
  );
}

/**
 * Prepares a refund of one payment received: amount (at most what remains refundable) and reason,
 * then the quote to confirm, then the order. An owner or a manager approves it at once when the
 * rules allow; otherwise it waits in the refunds list for a second person.
 */
export function RefundAction({
  collection,
  onChanged,
}: {
  collection: Collection;
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const { api } = useServices();
  const errorText = useRefundErrorText(collection.currency);
  const refundable = BigInt(collection.amount_minor) - BigInt(collection.refunded_minor);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ amount: refundable.toString(), reason: '' });
  const [quote, setQuote] = useState<RefundQuote | null>(null);
  const [order, setOrder] = useState<RefundOrder | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (refundable <= 0n) return <span>{t('refunds.fullyRefunded')}</span>;
  if (!open) {
    return (
      <button
        type="button"
        className="secondary"
        data-testid={`refund-${collection.payment_reference}`}
        onClick={() => setOpen(true)}
      >
        {t('refunds.refund')}
      </button>
    );
  }

  const prepare = async () => {
    setError(null);
    const amount = parseAmount(form.amount, collection.currency);
    if (amount === null || form.reason.trim().length < 3) {
      setError(t('refunds.invalid'));
      return;
    }
    setBusy(true);
    try {
      setQuote(
        await api.refundQuote(
          collection.payment_reference,
          { amount_minor: amount, reason: form.reason.trim() },
          newIdempotencyKey(),
        ),
      );
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    setError(null);
    setBusy(true);
    try {
      setOrder(await api.refundOrder(quote!.refund_quote_id, newIdempotencyKey()));
      onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" data-testid="refund-form">
      {error ? <Notice tone="error">{error}</Notice> : null}
      {order ? (
        order.status === 'COMPLETED' ? (
          <Notice>{t('refunds.done')}</Notice>
        ) : order.can_approve ? (
          <>
            <Summary r={order} />
            <ApproveRefund
              refund={order}
              onDone={(r) => {
                setOrder(r);
                onChanged();
              }}
            />
          </>
        ) : (
          <Notice>{t('refunds.waiting')}</Notice>
        )
      ) : quote ? (
        <>
          <Summary r={quote} />
          <button
            type="button"
            disabled={busy}
            data-testid="refund-confirm"
            onClick={() => void confirm()}
          >
            {t('refunds.confirm')}
          </button>
        </>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void prepare();
          }}
        >
          <Field
            label={t('refunds.amountField')}
            name="refund-amount"
            value={form.amount}
            onChange={(v) => setForm({ ...form, amount: v })}
          />
          <Field
            label={t('refunds.reason')}
            name="refund-reason"
            value={form.reason}
            onChange={(v) => setForm({ ...form, reason: v })}
          />
          <button type="submit" disabled={busy} data-testid="refund-prepare">
            {t('refunds.prepare')}
          </button>
        </form>
      )}
    </div>
  );
}

/** The organization's refunds; the ones this member may approve carry the approval form. */
export function RefundsList({ orgId, version }: { orgId: string; version: number }) {
  const { t, lang } = useI18n();
  const { api } = useServices();
  const { res, reload } = useResource(() => api.refunds(orgId), [api, orgId, version]);
  return (
    <>
      <h3>{t('refunds.title')}</h3>
      <StateView
        res={res}
        onRetry={reload}
        isEmpty={(d) => d.refunds.length === 0}
        emptyText={t('refunds.none')}
      >
        {(d) => (
          <ul data-testid="refunds">
            {d.refunds.map((r) => (
              <li key={r.refund_order_id}>
                {formatMinor(r.principal_minor, r.currency, lang)} — {r.reason} —{' '}
                {t(`refunds.status.${r.status}`)}
                {r.status === 'AWAITING_AUTHORIZATION' && r.can_approve ? (
                  <ApproveRefund refund={r} onDone={reload} />
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </StateView>
    </>
  );
}
