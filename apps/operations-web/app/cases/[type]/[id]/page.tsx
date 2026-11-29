'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import {
  CASE_SLUGS,
  type CaseDecision,
  type CaseType,
  caseTypeOf,
  type OpsCase,
} from '../../../../src/api/client';
import { AppError } from '../../../../src/api/errors';
import { useI18n } from '../../../../src/i18n';
import { useServices } from '../../../../src/services';
import {
  Field,
  Notice,
  Page,
  useDateText,
  useErrorText,
  useSignedIn,
  useStepUp,
} from '../../../../src/ui/components';
import { codeText, Details, statusText, useAmountText } from '../../../../src/ui/cases';
import { StateView } from '../../../../src/ui/state';
import { useResource } from '../../../../src/ui/use-resource';

/**
 * One case (ADR-0014). Opening it is logged with the case. The buttons follow allowed_decisions
 * and can_request; the server and the database refuse anything else (role, own account, two
 * people for money and recovery).
 */
export default function CasePage() {
  const { t } = useI18n();
  const { api } = useServices();
  const signedIn = useSignedIn();
  const { type: slug, id } = useParams<{ type: string; id: string }>();
  const type = caseTypeOf(slug);
  const [outcome, setOutcome] = useState<string | null>(null);
  const { res, reload } = useResource(
    () =>
      type ? api.openCase(type, id) : Promise.reject(new AppError('NOT_FOUND', 404, 'No case')),
    [api, type, id],
  );
  if (!signedIn) return null;

  return (
    <Page title={type ? t(`queues.types.${type}`) : t('queues.title')} nav>
      {type ? (
        <p>
          <Link href={`/queues/${CASE_SLUGS[type]}`}>{t('case.backToQueue')}</Link>
        </p>
      ) : null}
      {outcome ? <OutcomeNotice outcome={outcome} /> : null}
      <StateView res={res} onRetry={reload}>
        {(c) => (
          <CaseView
            c={c}
            type={type!}
            onDone={(out) => {
              setOutcome(out);
              reload();
            }}
          />
        )}
      </StateView>
    </Page>
  );
}

function OutcomeNotice({ outcome }: { outcome: string }) {
  const { t } = useI18n();
  if (outcome === 'DONE') return <Notice>{t('case.done')}</Notice>;
  if (outcome === 'REQUESTED') return <Notice>{t('case.requested')}</Notice>;
  if (outcome === 'COMPLETED') return <Notice>{t('case.outcomes.COMPLETED')}</Notice>;
  const reason = outcome.startsWith('FAILED:') ? outcome.slice('FAILED:'.length) : outcome;
  return (
    <Notice tone="error">
      {t('case.outcomes.FAILED', { reason: codeText(t, 'reasons', reason) })}
    </Notice>
  );
}

function CaseView({
  c,
  type,
  onDone,
}: {
  c: OpsCase;
  type: CaseType;
  onDone: (outcome: string) => void;
}) {
  const { t } = useI18n();
  const date = useDateText();
  const currency = typeof c.details['currency'] === 'string' ? c.details['currency'] : 'XAF';
  return (
    <>
      <section className="card">
        <h2>
          {t('case.details')} <span className="badge">{statusText(t, c.status)}</span>
        </h2>
        {c.simulation ? <p className="notice info">{t('case.simulation')}</p> : null}
        <Details data={c.details} currency={currency} />
      </section>
      <section className="card">
        <h2>{t('case.history')}</h2>
        {c.decisions.length === 0 ? (
          <p>{t('case.noHistory')}</p>
        ) : (
          <ol data-testid="case-history">
            {c.decisions.map((d, n) => (
              <li key={n}>
                <strong>{codeText(t, 'case.decisions', d.decision)}</strong> · {d.by.display_name}
                {d.by.is_me ? ` ${t('staff.me')}` : ''} · {date(d.at)}
                <br />
                {d.note}
              </li>
            ))}
          </ol>
        )}
      </section>
      {c.pending_request_id ? (
        <p className="notice info" data-testid="pending-request">
          {t('case.pendingRequest')} <Link href="/requests">{t('nav.requests')}</Link>
        </p>
      ) : null}
      {c.allowed_decisions.length > 0 ? (
        <DecisionForm c={c} type={type} onDone={onDone} />
      ) : c.open && !c.pending_request_id ? (
        <p className="notice info">{t('case.readOnly')}</p>
      ) : null}
      {c.can_request ? <RequestForm c={c} onDone={onDone} /> : null}
    </>
  );
}

function DecisionForm({
  c,
  type,
  onDone,
}: {
  c: OpsCase;
  type: CaseType;
  onDone: (outcome: string) => void;
}) {
  const { t } = useI18n();
  const { api } = useServices();
  const stepUp = useStepUp();
  const errorText = useErrorText();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const decide = async (decision: CaseDecision) => {
    setBusy(true);
    setError(null);
    try {
      const out = await stepUp(() => api.decideCase(type, c.case_id, decision, note.trim()));
      setNote('');
      onDone((out as OpsCase & { outcome?: string }).outcome ?? 'DONE');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card" data-testid="decide">
      <h2>{t('case.decide')}</h2>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Field label={t('case.note')} name="note" value={note} onChange={setNote} />
      {c.allowed_decisions.map((d) => (
        <span key={d}>
          <button
            type="button"
            data-testid={`decision-${d}`}
            className={d === 'RELEASE' || d === 'REJECT' ? 'secondary' : undefined}
            disabled={busy || note.trim().length < 3}
            onClick={() => void decide(d as CaseDecision)}
          >
            {codeText(t, `case.actions.${type}`, d)}
          </button>{' '}
        </span>
      ))}
      <p className="notice info">{t('case.noteRequired')}</p>
    </section>
  );
}

function RequestForm({ c, onDone }: { c: OpsCase; onDone: (outcome: string) => void }) {
  const { t } = useI18n();
  const { api } = useServices();
  const stepUp = useStepUp();
  const errorText = useErrorText();
  const amountText = useAmountText();
  const [reason, setReason] = useState('');
  const [amount, setAmount] = useState(c.max_credit_minor ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const credit = c.can_request === 'DISPUTE_CREDIT';
  const validAmount = /^[1-9][0-9]{0,15}$/.test(amount);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await stepUp(() =>
        api.createRequest(
          credit
            ? {
                kind: 'DISPUTE_CREDIT',
                reason: reason.trim(),
                dispute_id: c.case_id,
                amount_minor: amount,
              }
            : { kind: 'RECOVERY_APPROVAL', reason: reason.trim(), recovery_case_id: c.case_id },
        ),
      );
      setReason('');
      onDone('REQUESTED');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card" data-testid="prepare-request">
      <h2>{t(credit ? 'case.creditTitle' : 'case.recoveryTitle')}</h2>
      <p>{t(credit ? 'case.creditBody' : 'case.recoveryBody')}</p>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {credit ? (
        <>
          <Field label={t('case.amount')} name="amount" value={amount} onChange={setAmount} />
          {c.max_credit_minor ? (
            <p className="notice info">
              {t('case.maxCredit', {
                amount: amountText(
                  c.max_credit_minor,
                  typeof c.details['currency'] === 'string' ? c.details['currency'] : 'XAF',
                ),
              })}
            </p>
          ) : null}
        </>
      ) : null}
      <Field label={t('staff.reason')} name="reason" value={reason} onChange={setReason} />
      <button
        type="button"
        data-testid="submit-request"
        disabled={busy || reason.trim().length < 5 || (credit && !validAmount)}
        onClick={() => void submit()}
      >
        {t('staff.submit')}
      </button>
    </section>
  );
}
