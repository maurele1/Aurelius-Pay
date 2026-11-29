import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import CasePage from '../../app/cases/[type]/[id]/page';
import HomePage from '../../app/home/page';
import QueuePage from '../../app/queues/[type]/page';
import RequestsPage from '../../app/requests/page';
import SearchPage from '../../app/search/page';
import { errorReply, fakeApi as scripted, fakePasskey, renderPage, signIn, tokens } from './fake';
import { params } from './setup';

/** The scripted API, signed in by default (a route given here replaces the login). */
const fakeApi: typeof scripted = (routes) =>
  scripted({ 'POST /auth/passkeys/login': () => tokens(), ...routes });

const ME = '11111111-1111-4111-8111-111111111111';
const ORDER = '55555555-5555-4555-8555-555555555555';
const DISPUTE = '66666666-6666-4666-8666-666666666666';
const REQ = '77777777-7777-4777-8777-777777777777';

const me = (roles: string[]) => ({
  status: 200,
  body: { staff_user_id: ME, display_name: 'Fanta Fraude', roles, simulation: true },
});
const item = (patch: Record<string, unknown> = {}) => ({
  case_type: 'RISK_REVIEW',
  case_id: ORDER,
  reference: null,
  status: 'AWAITING_REVIEW',
  label: 'INTERNAL_TRANSFER',
  currency: 'XAF',
  amount_minor: '60600',
  assigned_to: null,
  pending_request_id: null,
  created_at: '2026-11-29T10:00:00Z',
  ...patch,
});
const riskCase = (patch: Record<string, unknown> = {}) => ({
  case_type: 'RISK_REVIEW',
  case_id: ORDER,
  status: 'AWAITING_REVIEW',
  open: true,
  details: {
    operation_type: 'INTERNAL_TRANSFER',
    currency: 'XAF',
    principal_minor: '60000',
    total_debit_minor: '60600',
    payee_name: 'Paul Mbarga',
    risk_reasons: ['NEW_BENEFICIARY_LARGE_AMOUNT'],
  },
  decisions: [],
  pending_request_id: null,
  allowed_decisions: ['CAPTURE', 'RELEASE'],
  can_request: null,
  max_credit_minor: null,
  simulation: true,
  ...patch,
});
const disputeCase = (patch: Record<string, unknown> = {}) => ({
  case_type: 'DISPUTE',
  case_id: DISPUTE,
  status: 'UNDER_REVIEW',
  open: true,
  details: {
    reference: 'DS-ABCDE12345',
    category: 'DEPOSIT_NOT_CREDITED',
    currency: 'XAF',
    amount_minor: '15000',
    description: 'Dépôt non crédité',
    customer: { display_name: 'Awa N.', account_number: 'APCM00000000000000' },
    evidence: [],
  },
  decisions: [
    {
      decision: 'TAKE',
      note: 'Je prends',
      at: '2026-11-29T10:00:00Z',
      by: { staff_user_id: ME, display_name: 'Sam Support', is_me: true },
    },
  ],
  pending_request_id: null,
  allowed_decisions: ['NOTE', 'REJECT', 'CLOSE_NO_CREDIT'],
  can_request: 'DISPUTE_CREDIT',
  max_credit_minor: '15000',
  simulation: true,
  ...patch,
});

beforeEach(() => {
  delete params.type;
  delete params.id;
});

describe('work queues', () => {
  it('home links only the queues of my roles, and the search', async () => {
    const { api } = fakeApi({ 'GET /ops/me': () => me(['FRAUD']) });
    await signIn(api);
    renderPage(<HomePage />, api);
    const list = await screen.findByTestId('my-queues');
    expect(list.textContent).toContain('Revues de risque');
    expect(list.textContent).not.toContain('Litiges');
    expect(screen.getByText(/Chercher un dossier/)).toBeTruthy();
  });

  it('a queue lists what each case is about, never who', async () => {
    params.type = 'risk-review';
    const { api, calls } = fakeApi({
      'GET /ops/queues/risk-review': () => ({
        status: 200,
        body: { case_type: 'RISK_REVIEW', items: [item()] },
      }),
    });
    await signIn(api);
    renderPage(<QueuePage />, api);
    const row = await screen.findByTestId(`case-${ORDER}`);
    expect(row.textContent).toContain('Transfert');
    expect(row.textContent).toMatch(/60.600 FCFA/);
    expect(row.querySelector('a')?.getAttribute('href')).toBe(`/cases/risk-review/${ORDER}`);
    expect(calls.some((c) => c.key === 'GET /ops/queues/risk-review')).toBe(true);
  });

  it('an unknown queue is not found without calling the API', async () => {
    params.type = 'payroll';
    const { api, calls } = fakeApi({});
    await signIn(api);
    renderPage(<QueuePage />, api);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(calls.filter((c) => c.key.startsWith('GET /ops/'))).toEqual([]);
  });

  it('a queue my role does not open shows the access-denied state', async () => {
    params.type = 'kyc';
    const { api } = fakeApi({
      'GET /ops/queues/kyc': () => errorReply('PERMISSION_DENIED', 403),
    });
    await signIn(api);
    renderPage(<QueuePage />, api);
    expect(await screen.findByTestId('state-denied')).toBeTruthy();
  });

  it('captures a held payment with a note after a fresh passkey check', async () => {
    params.type = 'risk-review';
    params.id = ORDER;
    let logins = 0;
    let fresh = false;
    const passkey = fakePasskey();
    const { api, calls } = fakeApi({
      ['GET /ops/cases/risk-review/' + ORDER]: () => ({
        status: 200,
        body: fresh
          ? riskCase({ status: 'COMPLETED', open: false, allowed_decisions: [] })
          : riskCase(),
      }),
      ['POST /ops/cases/risk-review/' + ORDER + '/decisions']: () => {
        if (!fresh) return errorReply('ADDITIONAL_VERIFICATION_REQUIRED', 403);
        return {
          status: 201,
          body: { ...riskCase({ status: 'COMPLETED' }), outcome: 'COMPLETED' },
        };
      },
      'POST /auth/passkeys/login-options': () => ({
        status: 200,
        body: { challenge_id: 'c2', options: {} },
      }),
      'POST /auth/passkeys/login': () => {
        logins += 1;
        fresh = logins > 1; // the first login is the sign-in, the second the passkey check
        return tokens(logins);
      },
    });
    await signIn(api);
    renderPage(<CasePage />, api, { passkey });
    expect((await screen.findByTestId('field-payee_name')).textContent).toBe('Paul Mbarga');
    expect(screen.getByTestId('field-risk_reasons').textContent).toBe(
      'gros montant vers un nouveau bénéficiaire',
    );
    const capture = screen.getByTestId<HTMLButtonElement>('decision-CAPTURE');
    expect(capture.disabled).toBe(true); // a note is required
    fireEvent.change(screen.getByRole('textbox', { name: /Note/ }), {
      target: { value: 'Bénéficiaire connu' },
    });
    fireEvent.click(capture);
    expect(await screen.findByText(/Paiement capturé/)).toBeTruthy();
    expect(passkey.get).toHaveBeenCalledTimes(1);
    const decided = calls.filter((c) => c.key.endsWith('/decisions'));
    expect(decided.at(-1)?.body).toEqual({ decision: 'CAPTURE', note: 'Bénéficiaire connu' });
    await waitFor(() => expect(screen.queryByTestId('decide')).toBeNull());
  });

  it('a capture refused by the payer’s limit says the money is returned', async () => {
    params.type = 'risk-review';
    params.id = ORDER;
    const { api } = fakeApi({
      ['GET /ops/cases/risk-review/' + ORDER]: () => ({ status: 200, body: riskCase() }),
      ['POST /ops/cases/risk-review/' + ORDER + '/decisions']: () => ({
        status: 201,
        body: { ...riskCase({ status: 'FAILED' }), outcome: 'FAILED:LIMIT_EXCEEDED' },
      }),
    });
    await signIn(api);
    renderPage(<CasePage />, api);
    fireEvent.change(await screen.findByRole('textbox', { name: /Note/ }), {
      target: { value: 'Vérifié' },
    });
    fireEvent.click(screen.getByTestId('decision-CAPTURE'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/limite du payeur/);
  });

  it('prepares a dispute credit up to the disputed amount; a refusal is explained', async () => {
    params.type = 'dispute';
    params.id = DISPUTE;
    const { api, calls } = fakeApi({
      ['GET /ops/cases/dispute/' + DISPUTE]: () => ({ status: 200, body: disputeCase() }),
      'POST /ops/requests': (body) =>
        (body as { amount_minor: string }).amount_minor === '15000'
          ? { status: 201, body: { request_id: REQ } }
          : {
              status: 409,
              body: {
                error: { code: 'CONFLICT', message: 'x', details: { reason: 'CREDIT_TOO_HIGH' } },
              },
            },
    });
    await signIn(api);
    renderPage(<CasePage />, api);
    const form = await screen.findByTestId('prepare-request');
    expect(form.textContent).toMatch(/Au plus 15.000 FCFA/);
    expect(screen.getByTestId('case-history').textContent).toContain('Pris en charge');
    fireEvent.change(screen.getByRole('textbox', { name: /Montant du crédit/ }), {
      target: { value: '99999' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: /Motif/ }), {
      target: { value: 'Dépôt confirmé par l’agent' },
    });
    fireEvent.click(screen.getByTestId('submit-request'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/dépasser le montant en litige/);
    fireEvent.change(screen.getByRole('textbox', { name: /Montant du crédit/ }), {
      target: { value: '15000' },
    });
    fireEvent.click(screen.getByTestId('submit-request'));
    expect(await screen.findByText(/Une autre personne doit l’approuver/)).toBeTruthy();
    expect(calls.filter((c) => c.key === 'POST /ops/requests').at(-1)?.body).toEqual({
      kind: 'DISPUTE_CREDIT',
      reason: 'Dépôt confirmé par l’agent',
      dispute_id: DISPUTE,
      amount_minor: '15000',
    });
  });

  it('a case with a pending request or read only shows no decision buttons', async () => {
    params.type = 'dispute';
    params.id = DISPUTE;
    const { api } = fakeApi({
      ['GET /ops/cases/dispute/' + DISPUTE]: () => ({
        status: 200,
        body: disputeCase({
          allowed_decisions: ['NOTE'],
          can_request: null,
          pending_request_id: REQ,
        }),
      }),
    });
    await signIn(api);
    renderPage(<CasePage />, api);
    expect(await screen.findByTestId('pending-request')).toBeTruthy();
    expect(screen.queryByTestId('decision-REJECT')).toBeNull();
    expect(screen.getByTestId('decision-NOTE')).toBeTruthy();
    expect(screen.queryByTestId('prepare-request')).toBeNull();
  });

  it('searches by reference or account number, never by name', async () => {
    const { api, calls } = fakeApi({
      'GET /ops/search?q=DS-ABCDE12345': () => ({
        status: 200,
        body: {
          items: [
            item({
              case_type: 'DISPUTE',
              case_id: DISPUTE,
              reference: 'DS-ABCDE12345',
              status: 'OPEN',
              label: 'DEPOSIT_NOT_CREDITED',
            }),
          ],
        },
      }),
      'GET /ops/search?q=Awa%20Nkolo': () => ({
        status: 400,
        body: { error: { code: 'VALIDATION_FAILED', message: 'x', details: { fields: ['q'] } } },
      }),
    });
    await signIn(api);
    renderPage(<SearchPage />, api);
    const input = screen.getByRole('textbox', { name: /Référence/ });
    fireEvent.change(input, { target: { value: 'Awa Nkolo' } });
    fireEvent.click(screen.getByRole('button', { name: 'Chercher' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    fireEvent.change(input, { target: { value: 'DS-ABCDE12345' } });
    fireEvent.click(screen.getByRole('button', { name: 'Chercher' }));
    const row = await screen.findByTestId(`case-${DISPUTE}`);
    expect(row.textContent).toContain('Dépôt non crédité');
    expect(calls.map((c) => c.key)).toContain('GET /ops/search?q=DS-ABCDE12345');
  });

  it('a dispute credit request shows its amount and links its case', async () => {
    const { api } = fakeApi({
      'GET /ops/requests?status=PENDING': () => ({
        status: 200,
        body: {
          requests: [
            {
              request_id: REQ,
              kind: 'DISPUTE_CREDIT',
              status: 'PENDING',
              reason: 'Dépôt confirmé',
              payload: { amount_minor: '15000', currency: 'XAF' },
              subject: null,
              case: { case_type: 'DISPUTE', case_id: DISPUTE },
              initiated_by: { staff_user_id: 'x', display_name: 'Sam Support', is_me: false },
              decided_by: null,
              decided_at: null,
              decision_note: null,
              approver_role: 'FINANCE',
              can_decide: true,
              can_cancel: false,
              expires_at: '2026-12-06T10:00:00Z',
              created_at: '2026-11-29T10:00:00Z',
            },
          ],
        },
      }),
    });
    await signIn(api);
    renderPage(<RequestsPage />, api);
    const card = await screen.findByTestId(`request-${REQ}`);
    expect(card.textContent).toContain('Crédit de litige');
    expect(screen.getByTestId('request-amount').textContent).toMatch(/15.000 FCFA/);
    expect(screen.getByText('Ouvrir le dossier').getAttribute('href')).toBe(
      `/cases/dispute/${DISPUTE}`,
    );
  });

  it('shows the queue in English too', async () => {
    params.type = 'dispute';
    const { api } = fakeApi({
      'GET /ops/queues/dispute': () => ({ status: 200, body: { case_type: 'DISPUTE', items: [] } }),
    });
    await signIn(api);
    renderPage(<QueuePage />, api, { language: 'en' });
    expect(await screen.findByText('Nothing waiting.')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Disputes');
  });
});
