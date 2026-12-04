import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import DashboardPage from '../../app/dashboard/page';
import HomePage from '../../app/home/page';
import { fakeApi as scripted, renderPage, signIn, tokens } from './fake';

const fakeApi: typeof scripted = (routes) =>
  scripted({ 'POST /auth/passkeys/login': () => tokens(), ...routes });

const buckets = (a: number, b: number, c: number) => ({ under_1h: a, under_24h: b, over_24h: c });
const report = {
  from: '2026-12-01',
  to: '2026-12-03',
  simulation: true,
  business: {
    persons_created: 12,
    accounts_created: 11,
    verified_accounts: 4,
    active_users: 7,
    repeat_users: 3,
    retention: { active_previous_period: 5, still_active: 4, rate_bp: 8000 },
    merchants_collecting: 2,
    payments: [
      {
        kind: 'INTERNAL_TRANSFER',
        created: 20,
        completed: 18,
        failed: 1,
        abandoned: 1,
        in_progress: 0,
        success_rate_bp: 9474,
        execution_seconds: { p50: 1, p95: 3 },
      },
    ],
    agents: {
      points_active: 3,
      points_serving: 2,
      tills_open_now: 1,
      deposits: 5,
      withdrawals_completed: 4,
      withdrawals_not_served: 1,
      withdrawal_service_rate_bp: 8000,
      delivery_seconds_p50: 240,
    },
    cash_reduction: {
      period: 'MONTH',
      currency: 'XAF',
      months: [
        {
          month: '2026-12',
          entries: 4,
          withdrawals: 2,
          people_withdrawing: 2,
          electronic_payments: 9,
          cash_out_rate_bp: 3000,
          electronic_use_rate_bp: 12500,
        },
      ],
      merchant_withdrawals: 'NOT_AVAILABLE',
    },
  },
  security: {
    uncertain_now: { payments: buckets(1, 0, 2), cash_withdrawals: buckets(0, 0, 0) },
    reconciliation_open: { on_time: 1, overdue: 1 },
    risk_decisions: { allowed: 30, step_up: 2, held_for_review: 1, denied: 4 },
    reviews: { let_through: 1, refused: 0 },
    pins_now: { locked: 1, blocked: 0 },
    recoveries: [],
    disputes: [{ category: 'DUPLICATE_PAYMENT', opened: 2, still_open: 1 }],
    disputes_by_point: [
      {
        point_id: '44444444-4444-4444-8444-444444444444',
        name: 'Agent Akwa',
        city: 'Douala',
        count: 2,
      },
    ],
    duplicates_absorbed: { replayed: 3, refused_while_running: 1 },
    circuits_stopped: ['CASH_WITHDRAWAL'],
  },
};
const me = (roles: string[]) => () => ({
  status: 200,
  body: {
    staff_user_id: '11111111-1111-4111-8111-111111111111',
    display_name: 'Fanny Fraude',
    roles,
    simulation: true,
  },
});

describe('business and security dashboard', () => {
  it('shows counts, rates and what is not measured, never a person', async () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Douala' }).format(
      new Date(),
    );
    const { api, calls } = fakeApi({
      [`GET /ops/dashboard?from=${today.slice(0, 8)}01&to=${today}`]: () => ({
        status: 200,
        body: report,
      }),
    });
    await signIn(api);
    renderPage(<DashboardPage />, api);
    const business = await screen.findByTestId('dashboard-business');
    expect(calls.some((c) => c.key.startsWith('GET /ops/dashboard'))).toBe(true);
    expect(within(business).getByTestId('dashboard-activeUsers').textContent).toContain('7');
    expect(within(business).getByTestId('payments-INTERNAL_TRANSFER').textContent).toContain(
      '94,7 %',
    );
    expect(within(business).getByTestId('cash-2026-12').textContent).toContain('125 %');
    const security = screen.getByTestId('dashboard-security');
    expect(within(security).getByTestId('dashboard-circuits').textContent).toContain(
      'Retraits d’espèces',
    );
    expect(within(security).getByTestId('uncertain-payments').textContent).toContain(
      'plus de 24 h : 2',
    );
    expect(within(security).getByTestId('dashboard-denied').textContent).toContain('4');
    expect(within(security).getByTestId('dashboard-points').textContent).toContain(
      'Agent Akwa, Douala : 2',
    );
    expect(within(security).getByTestId('dashboard-duplicates').textContent).toBe(
      '3 rejouées sans nouvel effet, 1 refusées pendant le traitement',
    );
  });

  it('home links the dashboard for fraud, not for support', async () => {
    const fraud = fakeApi({ 'GET /ops/me': me(['FRAUD']) });
    await signIn(fraud.api);
    const { unmount } = renderPage(<HomePage />, fraud.api);
    expect(await screen.findByTestId('dashboard-link')).toBeTruthy();
    unmount();
    const support = fakeApi({ 'GET /ops/me': me(['SUPPORT']) });
    await signIn(support.api);
    renderPage(<HomePage />, support.api);
    await screen.findByTestId('my-roles');
    expect(screen.queryByTestId('dashboard-link')).toBeNull();
  });
});
