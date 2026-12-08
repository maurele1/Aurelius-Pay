import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import FundingMethodsPage from '../../app/funding-methods/page';
import { fakeApi as scripted, renderPage, signIn, tokens } from './fake';

const fakeApi: typeof scripted = (routes) =>
  scripted({ 'POST /auth/passkeys/login': () => tokens(), ...routes });

const row = (method: string, extra: Record<string, unknown> = {}) => ({
  country: 'CM',
  method,
  connector: 'SIMULATED',
  provider_name: null,
  enabled: false,
  simulation: true,
  updated_at: '2026-12-08T08:00:00Z',
  pending_request_id: null as string | null,
  ...extra,
});
const list =
  (canPrepare: boolean, rows = [row('MTN_MOMO'), row('ORANGE_MONEY')]) =>
  () => ({
    status: 200,
    body: {
      funding_methods: rows,
      methods: ['MTN_MOMO', 'ORANGE_MONEY', 'CARD', 'CORRIDOR_PARTNER'],
      connectors: ['SIMULATED'],
      can_prepare: canPrepare,
      simulation: true,
    },
  });
const field = (name: string, value: string) =>
  fireEvent.change(document.querySelector(`[name="${name}"]`)!, { target: { value } });

describe('funding methods in the operations portal', () => {
  it('shows every method closed and simulated; compliance prepares an opening', async () => {
    let sent: unknown;
    const { api } = fakeApi({
      'GET /ops/funding-methods': list(true),
      'POST /ops/requests': (b) => {
        sent = b;
        return { status: 201, body: { request_id: 'r1' } };
      },
    });
    await signIn(api);
    renderPage(<FundingMethodsPage />, api);
    const card = await screen.findByTestId('funding-CM-MTN_MOMO');
    expect(within(card).getByTestId('funding-state').textContent).toBe('fermé');
    expect(card.textContent).toContain('SIMULATION');
    fireEvent.click(within(card).getByTestId('edit-CM-MTN_MOMO'));
    const prepare = screen.getByTestId<HTMLButtonElement>('prepare-funding');
    expect(prepare.disabled).toBe(true);
    fireEvent.click(document.querySelector('[name="enabled"]')!);
    field('provider_name', 'Agrégateur de test');
    field('reason', 'Ouverture en simulation');
    fireEvent.click(prepare);
    await waitFor(() =>
      expect(screen.getByTestId('funding-form').textContent).toContain('finance'),
    );
    expect(sent).toEqual({
      kind: 'FUNDING_METHOD_CHANGE',
      reason: 'Ouverture en simulation',
      funding_method: {
        country: 'CM',
        method: 'MTN_MOMO',
        connector: 'SIMULATED',
        provider_name: 'Agrégateur de test',
        enabled: true,
      },
    });
  });

  it('a reader sees a pending change, without any action', async () => {
    const { api } = fakeApi({
      'GET /ops/funding-methods': list(false, [row('CARD', { pending_request_id: 'r9' })]),
    });
    await signIn(api);
    renderPage(<FundingMethodsPage />, api);
    const card = await screen.findByTestId('funding-CM-CARD');
    expect(within(card).getByTestId('funding-pending')).toBeTruthy();
    expect(within(card).queryByRole('button')).toBeNull();
  });
});
