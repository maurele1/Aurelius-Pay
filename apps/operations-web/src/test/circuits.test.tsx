import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import CircuitsPage from '../../app/circuits/page';
import { fakeApi as scripted, renderPage, signIn, tokens } from './fake';

const fakeApi: typeof scripted = (routes) =>
  scripted({ 'POST /auth/passkeys/login': () => tokens(), ...routes });

const FRAUD = '11111111-1111-4111-8111-111111111111';
const state = (circuit: string, stopped: boolean, pending: string | null = null) => ({
  circuit,
  stopped,
  reason: stopped ? 'Incident chez le partenaire' : null,
  changed_by: stopped ? { staff_user_id: FRAUD, display_name: 'Fanny Fraude' } : null,
  changed_at: '2026-12-01T08:00:00Z',
  pending_reopen_request_id: pending,
});
const list =
  (circuits: ReturnType<typeof state>[], canStop: boolean, canRequestReopen: boolean) => () => ({
    status: 200,
    body: { circuits, can_stop: canStop, can_request_reopen: canRequestReopen, simulation: true },
  });
const field = (name: string, value: string) =>
  fireEvent.change(document.querySelector(`[name="${name}"]`)!, { target: { value } });

describe('emergency stop per circuit', () => {
  it('fraud stops a circuit with a reason; the state comes back stopped', async () => {
    let stopped = false;
    let sent: unknown;
    const { api } = fakeApi({
      'GET /ops/circuits': () =>
        list([state('INTERNAL_TRANSFER', stopped), state('PAYROLL', false)], true, false)(),
      'POST /ops/circuits/INTERNAL_TRANSFER/stop': (b) => {
        sent = b;
        stopped = true;
        return { status: 201, body: state('INTERNAL_TRANSFER', true) };
      },
    });
    await signIn(api);
    renderPage(<CircuitsPage />, api);
    const card = await screen.findByTestId('circuit-INTERNAL_TRANSFER');
    expect(within(card).getByTestId('circuit-state').textContent).toBe('ouvert');
    const stop = within(card).getByTestId<HTMLButtonElement>('stop-INTERNAL_TRANSFER');
    expect(stop.disabled).toBe(true);
    field('reason-INTERNAL_TRANSFER', 'Fraude massive en cours');
    fireEvent.click(stop);
    await waitFor(() =>
      expect(within(card).getByTestId('circuit-state').textContent).toBe('arrêté'),
    );
    expect(sent).toEqual({ reason: 'Fraude massive en cours' });
    expect(card.textContent).toContain('Fanny Fraude');
    // A stopped circuit offers no stop, and fraud does not ask for a reopening.
    expect(within(card).queryByTestId('stop-INTERNAL_TRANSFER')).toBeNull();
    expect(within(card).queryByTestId('reopen-INTERNAL_TRANSFER')).toBeNull();
  });

  it('finance asks for a reopening; a pending request is shown, never a second one', async () => {
    let sent: unknown;
    let pending: string | null = null;
    const { api } = fakeApi({
      'GET /ops/circuits': () => list([state('CASH_WITHDRAWAL', true, pending)], true, true)(),
      'POST /ops/requests': (b) => {
        sent = b;
        pending = 'r1';
        return { status: 201, body: { request_id: 'r1' } };
      },
    });
    await signIn(api);
    renderPage(<CircuitsPage />, api);
    const card = await screen.findByTestId('circuit-CASH_WITHDRAWAL');
    field('reason-CASH_WITHDRAWAL', 'Cause corrigée et vérifiée');
    fireEvent.click(within(card).getByTestId('reopen-CASH_WITHDRAWAL'));
    await waitFor(() => expect(card.textContent).toContain('attend une approbation'));
    expect(sent).toEqual({
      kind: 'CIRCUIT_REOPEN',
      reason: 'Cause corrigée et vérifiée',
      circuit: 'CASH_WITHDRAWAL',
    });
    expect(within(card).queryByTestId('reopen-CASH_WITHDRAWAL')).toBeNull();
  });

  it('support reads the state and the history, without any action', async () => {
    const { api } = fakeApi({
      'GET /ops/circuits': list([state('REFUND', true)], false, false),
      'GET /ops/circuits/REFUND/events': () => ({
        status: 200,
        body: {
          circuit: 'REFUND',
          events: [
            {
              action: 'STOP',
              reason: 'Incident chez le partenaire',
              by: { staff_user_id: FRAUD, display_name: 'Fanny Fraude' },
              request_id: null,
              at: '2026-12-01T08:00:00Z',
            },
          ],
        },
      }),
    });
    await signIn(api);
    renderPage(<CircuitsPage />, api);
    const card = await screen.findByTestId('circuit-REFUND');
    expect(within(card).queryByRole('textbox')).toBeNull();
    fireEvent.click(within(card).getByTestId('history-REFUND'));
    const events = await within(card).findByTestId('events-REFUND');
    expect(events.textContent).toContain('Arrêt');
    expect(events.textContent).toContain('Fanny Fraude');
  });
});
