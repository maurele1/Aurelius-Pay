'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { CircuitEvent, CircuitState } from '../../src/api/client';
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
 * Emergency stop per circuit (spec ch. 22, ADR-0024). Every staff member sees the state; fraud
 * and finance stop a circuit alone; finance asks for a reopening that fraud approves.
 */
export default function CircuitsPage() {
  const { t } = useI18n();
  const { api } = useServices();
  const signedIn = useSignedIn();
  const { res, reload } = useResource(() => api.circuits(), [api]);
  if (!signedIn) return null;

  return (
    <Page title={t('circuits.title')} nav>
      <p className="notice info">{t('circuits.help')}</p>
      <StateView res={res} onRetry={reload}>
        {(d) => (
          <>
            {d.circuits.map((c) => (
              <CircuitCard
                key={c.circuit}
                circuit={c}
                canStop={d.can_stop}
                canRequestReopen={d.can_request_reopen}
                onChange={reload}
              />
            ))}
          </>
        )}
      </StateView>
    </Page>
  );
}

function CircuitCard({
  circuit: c,
  canStop,
  canRequestReopen,
  onChange,
}: {
  circuit: CircuitState;
  canStop: boolean;
  canRequestReopen: boolean;
  onChange: () => void;
}) {
  const { t } = useI18n();
  const { api } = useServices();
  const stepUp = useStepUp();
  const errorText = useErrorText();
  const date = useDateText();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [history, setHistory] = useState<CircuitEvent[] | null>(null);
  const name = t(`circuits.names.${c.circuit}`);
  const ready = reason.trim().length >= 5;

  const act = async (run: () => Promise<unknown>, message: string) => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      await stepUp(run);
      setReason('');
      setDone(message);
      onChange();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const toggleHistory = async () => {
    if (history) return setHistory(null);
    try {
      setHistory((await api.circuitEvents(c.circuit)).events);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const mayStop = canStop && !c.stopped;
  const mayReopen = canRequestReopen && c.stopped && !c.pending_reopen_request_id;
  return (
    <section className="card" data-testid={`circuit-${c.circuit}`}>
      <h2>
        {name}{' '}
        <span className={`badge ${c.stopped ? 'error' : ''}`} data-testid="circuit-state">
          {t(c.stopped ? 'circuits.stopped' : 'circuits.open')}
        </span>
      </h2>
      {c.stopped && c.changed_by ? (
        <>
          <p>
            {t('circuits.since', { date: date(c.changed_at), name: c.changed_by.display_name })}
          </p>
          {c.reason ? <p>{t('circuits.stopReason', { reason: c.reason })}</p> : null}
        </>
      ) : null}
      {c.pending_reopen_request_id ? (
        <p>
          {t('circuits.reopenPending')} <Link href="/requests">{t('circuits.seeRequests')}</Link>
        </p>
      ) : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      {done ? <Notice>{done}</Notice> : null}
      {mayStop || mayReopen ? (
        <>
          <Field
            label={t('circuits.reason')}
            name={`reason-${c.circuit}`}
            value={reason}
            onChange={setReason}
          />
          {mayStop ? (
            <button
              type="button"
              data-testid={`stop-${c.circuit}`}
              disabled={busy || !ready}
              onClick={() =>
                void act(() => api.stopCircuit(c.circuit, reason.trim()), t('circuits.stoppedDone'))
              }
            >
              {t('circuits.stop')}
            </button>
          ) : (
            <button
              type="button"
              data-testid={`reopen-${c.circuit}`}
              disabled={busy || !ready}
              onClick={() =>
                void act(
                  () =>
                    api.createRequest({
                      kind: 'CIRCUIT_REOPEN',
                      reason: reason.trim(),
                      circuit: c.circuit,
                    }),
                  t('circuits.reopenRequested'),
                )
              }
            >
              {t('circuits.requestReopen')}
            </button>
          )}
        </>
      ) : null}
      <p>
        <button
          type="button"
          className="link"
          data-testid={`history-${c.circuit}`}
          onClick={() => void toggleHistory()}
        >
          {t(history ? 'circuits.hideHistory' : 'circuits.history')}
        </button>
      </p>
      {history ? (
        history.length === 0 ? (
          <p>{t('circuits.noHistory')}</p>
        ) : (
          <ul data-testid={`events-${c.circuit}`}>
            {history.map((e) => (
              <li key={`${e.action}-${e.at}`}>
                {date(e.at)} · {t(`circuits.actions.${e.action}`)} · {e.by.display_name} ·{' '}
                {e.reason}
              </li>
            ))}
          </ul>
        )
      ) : null}
    </section>
  );
}
