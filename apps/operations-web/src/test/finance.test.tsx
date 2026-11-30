import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AuditPage from '../../app/audit/page';
import CasePage from '../../app/cases/[type]/[id]/page';
import ChecksPage from '../../app/checks/page';
import HomePage from '../../app/home/page';
import PricingPage from '../../app/pricing/page';
import RevenuePage from '../../app/revenue/page';
import { errorReply, fakeApi as scripted, renderPage, signIn, tokens } from './fake';
import { params } from './setup';

/** The scripted API, signed in by default. */
const fakeApi: typeof scripted = (routes) =>
  scripted({ 'POST /auth/passkeys/login': () => tokens(), ...routes });

const ME = '11111111-1111-4111-8111-111111111111';
const RULE = '22222222-2222-4222-8222-222222222222';
const ITEM = '33333333-3333-4333-8333-333333333333';
const me = (roles: string[]) => () => ({
  status: 200,
  body: { staff_user_id: ME, display_name: 'Fidèle Finance', roles, simulation: true },
});
const rules = () => ({
  status: 200,
  body: {
    simulation: true,
    fee_rules: [
      {
        rule_id: RULE,
        rule_code: 'FICTIONAL_P2P_FEE',
        version: 1,
        operation_type: 'INTERNAL_TRANSFER',
        country: 'CM',
        currency: 'XAF',
        min_amount_minor: '1',
        max_amount_minor: null,
        fixed_minor: '0',
        rate_bp: 100,
        floor_minor: '0',
        cap_minor: null,
        rounding: 'DOWN',
        effective_from: '2026-01-01T00:00:00Z',
        effective_to: null,
        placeholder: true,
        justification: 'Valeur provisoire',
        state: 'IN_EFFECT',
      },
    ],
    tax_rules: [],
  },
});
const field = (name: string, value: string) =>
  fireEvent.change(document.querySelector(`[name="${name}"]`)!, { target: { value } });

describe('finance and audit screens', () => {
  afterEach(() => {
    delete params.type;
    delete params.id;
    vi.restoreAllMocks();
  });

  it('home links finance and audit tools by role', async () => {
    const { api } = fakeApi({ 'GET /ops/me': me(['FINANCE']) });
    await signIn(api);
    renderPage(<HomePage />, api);
    const links = await screen.findByTestId('finance-links');
    expect(links.textContent).toContain('Frais et taxes');
    expect(links.textContent).toContain('Contrôles du registre');
    expect(links.textContent).not.toContain('Journal d’audit');
  });

  it('finance prepares a new fee version from a future date; never an edit', async () => {
    let sent: unknown;
    const { api } = fakeApi({
      'GET /ops/me': me(['FINANCE']),
      'GET /ops/pricing/rules': rules,
      'POST /ops/requests': (b) => {
        sent = b;
        return { status: 201, body: { request_id: 'r1' } };
      },
    });
    await signIn(api);
    renderPage(<PricingPage />, api);
    const row = await screen.findByTestId(`rule-${RULE}`);
    expect(row.textContent).toContain('FICTIONAL_P2P_FEE v1 · provisoire');
    expect(row.textContent).toContain('en vigueur');
    expect(screen.getByText(/SIMULATION/, { selector: 'p.notice' })).toBeTruthy();
    fireEvent.click(await screen.findByText('Préparer une nouvelle version'));
    field('rate_bp', '150');
    field('effective_from', '2040-01-01T00:00');
    field('reason', 'Nouvelle grille');
    const submit = screen.getByTestId<HTMLButtonElement>('submit-rule');
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    expect(await screen.findByText(/Une autre personne doit l’approuver/)).toBeTruthy();
    expect(sent).toMatchObject({
      kind: 'FEE_RULE_CHANGE',
      action: 'NEW_VERSION',
      reason: 'Nouvelle grille',
      rule: { rule_code: 'FICTIONAL_P2P_FEE', rate_bp: 150, fixed_minor: '0', currency: 'XAF' },
    });
    expect((sent as { rule: { effective_from: string } }).rule.effective_from).toMatch(
      /^2040-01-01/,
    );
  });

  it('an auditor reads the rules but cannot prepare a version', async () => {
    const { api } = fakeApi({ 'GET /ops/me': me(['AUDITOR']), 'GET /ops/pricing/rules': rules });
    await signIn(api);
    renderPage(<PricingPage />, api);
    await screen.findByTestId(`rule-${RULE}`);
    await waitFor(() => expect(screen.queryByText('Préparer une nouvelle version')).toBeNull());
  });

  it('a reconciliation adjustment that would overdraw is explained', async () => {
    params.type = 'reconciliation';
    params.id = ITEM;
    let sent: unknown;
    const { api } = fakeApi({
      'GET /ops/me': me(['FINANCE']),
      [`GET /ops/cases/reconciliation/${ITEM}`]: () => ({
        status: 200,
        body: {
          case_type: 'RECONCILIATION',
          case_id: ITEM,
          status: 'UNDER_REVIEW',
          open: true,
          details: {
            reference: 'RC-ABCDE12345',
            kind: 'SETTLEMENT_MISMATCH',
            source: 'FINANCE',
            currency: 'XAF',
            difference_minor: '2500',
            description: 'Écart de règlement',
          },
          decisions: [],
          pending_request_id: null,
          allowed_decisions: ['NOTE'],
          can_request: 'ADJUSTMENT',
          max_credit_minor: null,
          simulation: true,
        },
      }),
      'POST /ops/requests': (b) => {
        sent = b;
        return {
          status: 422,
          body: {
            error: {
              code: 'VALIDATION_FAILED',
              message: 'x',
              details: { reason: 'ADJUSTMENT_WOULD_OVERDRAW' },
            },
          },
        };
      },
    });
    await signIn(api);
    renderPage(<CasePage />, api);
    await screen.findByTestId('prepare-resolution');
    expect(screen.getByTestId('field-kind').textContent).toContain('écart de règlement partenaire');
    field('account', 'APCM00000000000000');
    field('direction', 'DEBIT');
    field('amount', '2500');
    field('reason', 'Débit dû selon le relevé');
    fireEvent.click(screen.getByTestId('submit-resolution'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/solde du client négatif/);
    expect(sent).toMatchObject({
      kind: 'ADJUSTMENT',
      reconciliation_item_id: ITEM,
      direction: 'DEBIT',
      counterpart: 'SUSPENSE',
      amount_minor: '2500',
    });
  });

  it('shows revenue apart from taxes and customer funds, for the period asked', async () => {
    const asked: string[] = [];
    const report = (from: string, to: string) => () => {
      asked.push(`${from}..${to}`);
      return {
        status: 200,
        body: {
          from,
          to,
          simulation: true,
          currencies: [
            {
              currency: 'XAF',
              volumes: [{ kind: 'INTERNAL_TRANSFER', count: 3, amount_minor: '30000' }],
              gross_revenue_minor: '1500',
              revenue_by_source: [{ code: 'INTERNAL_TRANSFER', amount_minor: '1500' }],
              agent_commissions_minor: '200',
              losses_minor: '0',
              variable_costs: 'NOT_TRACKED',
              net_revenue_minor: '1300',
              taxes_collected_minor: '290',
              taxes_remitted_minor: '0',
              taxes_by_code: [{ code: 'TVA', amount_minor: '290' }],
              customer_funds_minor: {
                customers: '1250000',
                businesses: '0',
                agents: '40000',
                groups: '0',
              },
            },
          ],
        },
      };
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-30T10:00:00Z'));
    const { api } = fakeApi({
      'GET /ops/finance/revenue?from=2026-11-01&to=2026-11-30': report('2026-11-01', '2026-11-30'),
      'GET /ops/finance/revenue?from=2026-10-01&to=2026-10-31': report('2026-10-01', '2026-10-31'),
    });
    await signIn(api);
    renderPage(<RevenuePage />, api);
    expect((await screen.findByTestId('revenue-gross')).textContent).toMatch(/1.500 FCFA/);
    expect(screen.getByTestId('revenue-net').textContent).toMatch(/Revenu net.*1.300 FCFA/);
    expect(screen.getByTestId('revenue-taxesCollected').textContent).toMatch(/290 FCFA/);
    expect(screen.getByTestId('revenue-customers').textContent).toMatch(/1.250.000 FCFA/);
    expect(screen.getByTestId('revenue-variable').textContent).toContain('Pas encore suivis');
    expect(screen.getByTestId('volume-INTERNAL_TRANSFER').textContent).toMatch(/3.*30.000 FCFA/);
    expect(screen.getByText(/ces revenus aussi/)).toBeTruthy();

    field('from', '2026-10-01');
    field('to', '2026-10-31');
    fireEvent.click(screen.getByTestId('show-revenue'));
    await waitFor(() =>
      expect(asked).toEqual(['2026-11-01..2026-11-30', '2026-10-01..2026-10-31']),
    );
    field('to', '2026-09-01');
    expect(screen.getByTestId<HTMLButtonElement>('show-revenue').disabled).toBe(true);
    vi.useRealTimers();
  });

  it('lists daily checks; finance reports a settlement gap', async () => {
    let sent: unknown;
    const { api } = fakeApi({
      'GET /ops/me': me(['FINANCE']),
      'GET /ops/ledger-checks': () => ({
        status: 200,
        body: {
          runs: [
            {
              run_id: 'run1',
              business_date: '2026-11-28',
              status: 'FAILED',
              findings: 2,
              started_at: '2026-11-28T23:30:00Z',
              finished_at: '2026-11-28T23:30:02Z',
            },
          ],
        },
      }),
      'POST /ops/reconciliation-items': (b) => {
        sent = b;
        return { status: 201, body: { reconciliation_item_id: ITEM, reference: 'RC-ABCDE12345' } };
      },
    });
    await signIn(api);
    renderPage(<ChecksPage />, api);
    const run = await screen.findByTestId('run-2026-11-28');
    expect(run.textContent).toContain('écarts trouvés');
    field('difference_minor', '-2500');
    field('description', 'Relevé GIMAC simulé');
    fireEvent.click(await screen.findByTestId('submit-mismatch'));
    expect(await screen.findByText(/Dossier RC-ABCDE12345 ouvert/)).toBeTruthy();
    expect(sent).toEqual({
      currency: 'XAF',
      difference_minor: '-2500',
      description: 'Relevé GIMAC simulé',
    });
  });

  it('the audit trail filters, pages and exports as CSV', async () => {
    const created = vi.fn(() => 'blob:csv');
    URL.createObjectURL = created;
    URL.revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const event = (id: string) => ({
      id,
      at: '2026-11-29T10:00:00Z',
      actor: { user_id: ME, staff_name: 'Aline Audit' },
      action: 'OPS_CASE_DECIDED',
      object_type: 'dispute',
      object_id: 'd1',
      correlation_id: null,
      details: { decision: 'TAKE' },
    });
    const { api, calls } = fakeApi({
      'GET /ops/audit/events?action=OPS_CASE_DECIDED': () => ({
        status: 200,
        body: { events: [event('9')], next_before: '9' },
      }),
      'GET /ops/audit/events?action=OPS_CASE_DECIDED&before=9': () => ({
        status: 200,
        body: { events: [event('8')], next_before: null },
      }),
      'GET /ops/audit/events/export?action=OPS_CASE_DECIDED': () => ({
        status: 200,
        text: 'id,at\r\n9,x\r\n',
      }),
    });
    await signIn(api);
    renderPage(<AuditPage />, api);
    field('action', 'OPS_CASE_DECIDED');
    fireEvent.click(screen.getByTestId('audit-search'));
    expect((await screen.findByTestId('event-9')).textContent).toContain('Aline Audit');
    fireEvent.click(screen.getByText('Plus ancien'));
    expect(await screen.findByTestId('event-8')).toBeTruthy();
    fireEvent.click(screen.getByTestId('audit-export'));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(created).toHaveBeenCalledTimes(1);
    expect(
      calls.some((c) => c.key === 'GET /ops/audit/events/export?action=OPS_CASE_DECIDED'),
    ).toBe(true);
  });

  it('the audit trail is refused to other roles', async () => {
    const { api } = fakeApi({
      'GET /ops/audit/events': () => errorReply('PERMISSION_DENIED', 403),
    });
    await signIn(api);
    renderPage(<AuditPage />, api);
    fireEvent.click(screen.getByTestId('audit-search'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Ton rôle ne permet pas/);
  });
});
