'use client';

import { useState } from 'react';
import type { PricingRule } from '../../src/api/client';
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
import { codeText, useAmountText } from '../../src/ui/cases';
import { StateView } from '../../src/ui/state';
import { useResource } from '../../src/ui/use-resource';

type Kind = 'FEE_RULE_CHANGE' | 'TAX_RULE_CHANGE';

/**
 * Fee and tax rules (ADR-0015). Every version stays visible; a change is a new version from a
 * future date, prepared by finance and approved by a second person (finance for a fee,
 * compliance for a tax). Outside production every rule made here is a placeholder.
 */
export default function PricingPage() {
  const { t } = useI18n();
  const { api } = useServices();
  const signedIn = useSignedIn();
  const me = useResource(() => api.me(), [api]);
  const { res, reload } = useResource(() => api.pricingRules(), [api]);
  const [editing, setEditing] = useState<{ kind: Kind; rule: PricingRule } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  if (!signedIn) return null;
  const canPrepare = me.res.state === 'ready' && me.res.data.roles.includes('FINANCE');

  return (
    <Page title={t('pricing.title')} nav>
      <p className="notice info">{t('pricing.help')}</p>
      {notice ? <Notice>{notice}</Notice> : null}
      <StateView res={res} onRetry={reload}>
        {(d) => (
          <>
            {d.simulation ? <p className="notice info">{t('pricing.simulation')}</p> : null}
            {editing ? (
              <ChangeForm
                kind={editing.kind}
                rule={editing.rule}
                onCancel={() => setEditing(null)}
                onDone={() => {
                  setEditing(null);
                  setNotice(t('pricing.prepared'));
                  reload();
                }}
              />
            ) : null}
            <h2>{t('pricing.fees')}</h2>
            <RuleTable
              rules={d.fee_rules}
              codeKey="rule_code"
              onChange={canPrepare ? (rule) => setEditing({ kind: 'FEE_RULE_CHANGE', rule }) : null}
            />
            <h2>{t('pricing.taxes')}</h2>
            <RuleTable
              rules={d.tax_rules}
              codeKey="tax_code"
              onChange={canPrepare ? (rule) => setEditing({ kind: 'TAX_RULE_CHANGE', rule }) : null}
            />
          </>
        )}
      </StateView>
    </Page>
  );
}

function RuleTable({
  rules,
  codeKey,
  onChange,
}: {
  rules: PricingRule[];
  codeKey: 'rule_code' | 'tax_code';
  onChange: ((rule: PricingRule) => void) | null;
}) {
  const { t } = useI18n();
  const date = useDateText();
  const amount = useAmountText();
  if (rules.length === 0) return <p>{t('pricing.empty')}</p>;
  return (
    <div className="table">
      <table>
        <thead>
          <tr>
            <th>{t('pricing.code')}</th>
            <th>{t('pricing.operation')}</th>
            <th>{t('pricing.rate')}</th>
            <th>{t('pricing.period')}</th>
            <th>{t('pricing.state')}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rules.map((r) => (
            <tr key={r.rule_id} data-testid={`rule-${r.rule_id}`}>
              <td>
                {t('pricing.version', { code: String(r[codeKey]), version: r.version })}
                {r.placeholder ? ` · ${t('pricing.placeholder')}` : ''}
              </td>
              <td>{codeText(t, 'case.labels', String(r['operation_type']))}</td>
              <td>
                {(Number(r['rate_bp']) / 100).toLocaleString()} %
                {r['fixed_minor'] !== '0'
                  ? ` + ${amount(String(r['fixed_minor']), String(r['currency']))}`
                  : ''}
              </td>
              <td>
                {date(r.effective_from)} → {r.effective_to ? date(r.effective_to) : '…'}
              </td>
              <td>
                <span className="badge">{t(`pricing.states.${r.state}`)}</span>
              </td>
              <td>
                {onChange && r.state === 'IN_EFFECT' ? (
                  <button type="button" className="secondary" onClick={() => onChange(r)}>
                    {t('pricing.newVersion')}
                  </button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const tomorrow = () => {
  const d = new Date(Date.now() + 24 * 3600 * 1000);
  return `${d.toISOString().slice(0, 10)}T00:00`;
};

/** A new version from an existing one: only the price changes here, from a future date. */
function ChangeForm({
  kind,
  rule,
  onCancel,
  onDone,
}: {
  kind: Kind;
  rule: PricingRule;
  onCancel: () => void;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const { api } = useServices();
  const stepUp = useStepUp();
  const errorText = useErrorText();
  const fee = kind === 'FEE_RULE_CHANGE';
  const str = (k: string) => {
    const v = rule[k];
    return typeof v === 'string' || typeof v === 'number' ? String(v) : '';
  };
  const [rate, setRate] = useState(str('rate_bp'));
  const [fixed, setFixed] = useState(str('fixed_minor'));
  const [floor, setFloor] = useState(str(fee ? 'floor_minor' : 'threshold_minor'));
  const [cap, setCap] = useState(str('cap_minor'));
  const [from, setFrom] = useState(tomorrow());
  const [basis, setBasis] = useState(str(fee ? 'justification' : 'legal_basis'));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const int = /^(0|[1-9][0-9]{0,15})$/;
  const ready =
    /^(0|[1-9][0-9]{0,3}|10000)$/.test(rate) &&
    int.test(fixed) &&
    int.test(floor) &&
    (cap === '' || int.test(cap)) &&
    basis.trim().length >= 5 &&
    reason.trim().length >= 5 &&
    !Number.isNaN(new Date(from).getTime());

  const submit = async () => {
    setBusy(true);
    setError(null);
    const effective = new Date(from).toISOString();
    const common = {
      operation_type: str('operation_type') as never,
      // A new version keeps the country and currency of the rule it replaces (ADR-0026).
      currency: str('currency'),
      fixed_minor: fixed,
      rate_bp: Number(rate),
      cap_minor: cap === '' ? null : cap,
      rounding: str('rounding') as 'DOWN' | 'UP' | 'HALF_UP',
      effective_from: effective,
    };
    try {
      await stepUp(() =>
        api.createRequest(
          fee
            ? {
                kind: 'FEE_RULE_CHANGE',
                reason: reason.trim(),
                action: 'NEW_VERSION',
                rule: {
                  ...common,
                  rule_code: str('rule_code'),
                  country: str('country'),
                  min_amount_minor: str('min_amount_minor'),
                  max_amount_minor: rule['max_amount_minor'] ? str('max_amount_minor') : null,
                  floor_minor: floor,
                  justification: basis.trim(),
                },
              }
            : {
                kind: 'TAX_RULE_CHANGE',
                reason: reason.trim(),
                action: 'NEW_VERSION',
                rule: {
                  ...common,
                  tax_code: str('tax_code'),
                  jurisdiction: str('jurisdiction'),
                  legal_basis: basis.trim(),
                  collector: str('collector'),
                  base: str('base') as 'PRINCIPAL' | 'FEE',
                  threshold_minor: floor,
                },
              },
        ),
      );
      onDone();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card" data-testid="rule-change">
      <h2>{t('pricing.changeTitle', { code: str(fee ? 'rule_code' : 'tax_code') })}</h2>
      <p>{t(fee ? 'pricing.feeApprover' : 'pricing.taxApprover')}</p>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Field label={t('pricing.rateBp')} name="rate_bp" value={rate} onChange={setRate} />
      <Field label={t('pricing.fixed')} name="fixed_minor" value={fixed} onChange={setFixed} />
      <Field
        label={t(fee ? 'pricing.floor' : 'pricing.threshold')}
        name="floor"
        value={floor}
        onChange={setFloor}
      />
      <Field label={t('pricing.cap')} name="cap_minor" value={cap} onChange={setCap} />
      <label className="field">
        <span>{t('pricing.effectiveFrom')}</span>
        <input
          type="datetime-local"
          name="effective_from"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
        />
      </label>
      <Field
        label={t(fee ? 'pricing.justification' : 'pricing.legalBasis')}
        name="basis"
        value={basis}
        onChange={setBasis}
      />
      <Field label={t('staff.reason')} name="reason" value={reason} onChange={setReason} />
      <button
        type="button"
        data-testid="submit-rule"
        disabled={busy || !ready}
        onClick={() => void submit()}
      >
        {t('staff.submit')}
      </button>{' '}
      <button type="button" className="secondary" onClick={onCancel}>
        {t('common.back')}
      </button>
    </section>
  );
}
