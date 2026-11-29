import { fireEvent, screen, waitFor } from 'expo-router/testing-library';
import type {
  ContributionQuote,
  DistributionProposal,
  Group,
  GroupRound,
  GroupRules,
} from '../api/client';
import { ACCOUNT_ID, FakeBackend, ORDER_ID, order, quote } from './fake-backend';
import { setup } from './render';
import { allRoutes } from './routes';

const PIN = '135790';
const GROUP_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const ME = 'e1111111-1111-4111-8111-111111111111';
const AWA = 'e2222222-2222-4222-8222-222222222222';
const PAUL = 'e3333333-3333-4333-8333-333333333333';
const MY_CONTRIBUTION = 'f1111111-1111-4111-8111-111111111111';
const PROPOSAL_ID = 'f2222222-2222-4222-8222-222222222222';

async function pressPin(pin: string) {
  for (const d of pin) await fireEvent.press(screen.getByTestId(`pin-key-${d}`));
}

function rules(patch: Partial<GroupRules> = {}): GroupRules {
  return {
    version_no: 1,
    status: 'PROPOSED',
    contribution_minor: '10000',
    frequency: 'WEEKLY',
    start_date: '2026-11-29',
    exit_terms: 'Sortie possible après avoir reçu son tour et payé les tours restants.',
    payout_order: [
      { membership_id: AWA, display_name: 'Awa N.' },
      { membership_id: ME, display_name: 'Marie K.' },
      { membership_id: PAUL, display_name: 'Paul B.' },
    ],
    rules_hash: 'd'.repeat(64),
    activated_at: null,
    accepted_by_me: false,
    accepted_count: 2,
    member_count: 3,
    ...patch,
  };
}

function group(patch: Partial<Group> = {}, myStatus: 'INVITED' | 'ACTIVE' = 'ACTIVE'): Group {
  return {
    group_id: GROUP_ID,
    name: 'Tontine du quartier',
    kind: 'ROTATING_FIXED',
    currency: 'XAF',
    holding_mode: 'DIRECT',
    status: 'FORMING',
    started_at: null,
    completed_at: null,
    created_at: new Date().toISOString(),
    my_membership: { membership_id: ME, role: 'MEMBER', status: myStatus, is_responsible: false },
    members: [
      {
        membership_id: AWA,
        display_name: 'Awa N.',
        role: 'RESPONSIBLE',
        status: 'ACTIVE',
        is_me: false,
        accepted_pending_rules: true,
      },
      {
        membership_id: ME,
        display_name: 'Marie K.',
        role: 'MEMBER',
        status: myStatus,
        is_me: true,
        accepted_pending_rules: myStatus === 'ACTIVE' ? false : null,
      },
    ],
    active_rules: null,
    pending_rules: null,
    ...patch,
  };
}

const started = (): Group =>
  group({
    status: 'ACTIVE',
    started_at: new Date().toISOString(),
    active_rules: rules({ status: 'ACTIVE', accepted_by_me: true, accepted_count: 3 }),
  });

const rounds: GroupRound[] = [
  {
    schedule_id: 'a1111111-1111-4111-8111-111111111111',
    round_no: 1,
    opens_on: '2026-11-29',
    due_on: '2026-11-29',
    status: 'OPEN',
    open: true,
    amount_minor: '10000',
    beneficiary: { membership_id: AWA, display_name: 'Awa N.', is_me: false },
    collected_minor: '10000',
    expected_minor: '20000',
    contributions: [
      {
        contribution_id: MY_CONTRIBUTION,
        member: { display_name: 'Marie K.', is_me: true },
        amount_minor: '10000',
        status: 'DUE',
        paid_at: null,
        can_pay: true,
      },
      {
        contribution_id: null,
        member: { display_name: 'Paul B.', is_me: false },
        amount_minor: '10000',
        status: 'PAID',
        paid_at: new Date().toISOString(),
        can_pay: false,
      },
    ],
  },
  {
    schedule_id: 'a2222222-2222-4222-8222-222222222222',
    round_no: 2,
    opens_on: '2026-11-30',
    due_on: '2026-12-06',
    status: 'OPEN',
    open: false,
    amount_minor: '10000',
    beneficiary: { membership_id: ME, display_name: 'Marie K.', is_me: true },
    collected_minor: '0',
    expected_minor: '20000',
    contributions: [
      {
        contribution_id: null,
        member: { display_name: 'Awa N.', is_me: false },
        amount_minor: '10000',
        status: 'DUE',
        paid_at: null,
        can_pay: false,
      },
    ],
  },
];

const contributionQuote: ContributionQuote = {
  ...quote,
  operation_type: 'GROUP_CONTRIBUTION',
  contribution_id: MY_CONTRIBUTION,
  contribution: {
    contribution_id: MY_CONTRIBUTION,
    group_id: GROUP_ID,
    group_name: 'Tontine du quartier',
    round_no: 1,
    due_on: '2026-11-29',
    status: 'DUE',
  },
};

function groupBackend(initial: Group) {
  let current = initial;
  return new FakeBackend()
    .on('GET /groups', () => ({ status: 200, body: { groups: [current] } }))
    .on(`GET /groups/${GROUP_ID}`, () => ({ status: 200, body: current }))
    .on(`POST /groups/${GROUP_ID}/join`, () => {
      current = group({ pending_rules: rules() });
      return { status: 200, body: current };
    })
    .on(`POST /groups/${GROUP_ID}/consents`, () => {
      current = started();
      return { status: 201, body: current };
    })
    .on(`GET /groups/${GROUP_ID}/schedules`, () => ({
      status: 200,
      body: { group_id: GROUP_ID, currency: 'XAF', rounds },
    }))
    .on('POST /contribution-quotes', () => ({ status: 201, body: contributionQuote }))
    .on(`POST /payment-orders/${ORDER_ID}/authorizations`, () => ({
      status: 201,
      body: { ...order('COMPLETED'), operation_type: 'GROUP_CONTRIBUTION' },
    }));
}

describe('tontines', () => {
  it('opens from Pay, joins an invitation with my account, then accepts the exact rules shown', async () => {
    const backend = groupBackend(group({}, 'INVITED'));
    await setup(allRoutes, '/pay', { backend });
    await fireEvent.press(await screen.findByTestId('pay-groups'));
    expect(await screen.findByText('Invitation reçue')).toBeTruthy();
    expect(screen.getByText(/ne garde pas d'argent/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId(`group-${GROUP_ID}`));

    await fireEvent.press(await screen.findByTestId('group-join'));
    const join = backend.calls.find((c) => c.path === `/groups/${GROUP_ID}/join`);
    expect(join?.body).toEqual({ payment_account_id: ACCOUNT_ID });

    // Every term is shown before accepting: amount, frequency, order, exit terms.
    expect(await screen.findByTestId('rules-1')).toBeTruthy();
    expect(screen.getByText('Chaque semaine')).toBeTruthy();
    expect(screen.getByText('Tour 2 : Marie K.')).toBeTruthy();
    expect(screen.getByText(/Sortie possible/)).toBeTruthy();
    expect(screen.getByText('Acceptées par 2 membre(s) sur 3')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('rules-accept'));
    const consent = backend.calls.find((c) => c.path === `/groups/${GROUP_ID}/consents`);
    expect(consent?.body).toEqual({ version_no: 1, rules_hash: 'd'.repeat(64) });
    expect(await screen.findByText('Règles en vigueur')).toBeTruthy();
    expect(screen.getByTestId('group-calendar')).toBeTruthy();
  });

  it('declines an invitation and goes back to the list', async () => {
    const backend = groupBackend(group({}, 'INVITED')).on(
      `POST /groups/${GROUP_ID}/decline`,
      () => ({ status: 200, body: { group_id: GROUP_ID, status: 'DECLINED' } }),
    );
    await setup(allRoutes, `/groups/${GROUP_ID}`, { backend });
    await fireEvent.press(await screen.findByTestId('group-decline'));
    expect(await screen.findByTestId('group-create')).toBeTruthy();
  });

  it('shows who paid without amounts of anyone’s account, and only my contribution is payable', async () => {
    await setup(allRoutes, `/groups/${GROUP_ID}/schedule`, { backend: groupBackend(started()) });
    expect(await screen.findByTestId('round-1')).toBeTruthy();
    expect(screen.getByText('Tour 1 : Awa N.')).toBeTruthy();
    expect(screen.getByText('Payé')).toBeTruthy();
    expect(
      screen.getByText("C'est ton tour : les autres membres te paient directement."),
    ).toBeTruthy();
    expect(screen.getByText("S'ouvre le 2026-11-30")).toBeTruthy();
    expect(screen.getByTestId('pay-round-1')).toBeTruthy();
    expect(screen.queryByTestId('pay-round-2')).toBeNull();
  });

  it('pays my contribution: server quote, review with fees and taxes, PIN, passkey', async () => {
    const backend = groupBackend(started());
    const { passkey } = await setup(allRoutes, `/groups/${GROUP_ID}/schedule`, { backend });
    await fireEvent.press(await screen.findByTestId('pay-round-1'));

    const q = backend.calls.find((c) => c.path === '/contribution-quotes')!;
    expect(q.body).toEqual({ contribution_id: MY_CONTRIBUTION });
    expect(q.headers['Idempotency-Key']).toBeTruthy();

    expect(await screen.findByText('Cotisation à « Tontine du quartier », tour 1')).toBeTruthy();
    expect(screen.getByText('Awa N.')).toBeTruthy();
    expect(screen.getByText(/10\s110/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('confirm'));
    await pressPin(PIN);

    expect(await screen.findByTestId('back-to-calendar')).toBeTruthy();
    expect(passkey.gets).toBe(1);
    const auth = backend.calls.find((c) => c.path === `/payment-orders/${ORDER_ID}/authorizations`);
    expect(auth).toBeTruthy();
    // The PIN goes only to verify-transaction, never with the quote, the order or the signature.
    const others = backend.calls.filter((c) => c.path !== '/security/pin/verify-transaction');
    expect(JSON.stringify(others.map((c) => c.body))).not.toContain(PIN);
  });

  it('a contribution already paid elsewhere is refused with its reason, never paid twice', async () => {
    const backend = groupBackend(started()).on(
      `POST /payment-orders/${ORDER_ID}/authorizations`,
      () => ({
        status: 409,
        body: {
          error: {
            code: 'CONFLICT',
            message: 'x',
            correlation_id: 't',
            details: { reason: 'ALREADY_PAID' },
          },
        },
      }),
    );
    await setup(allRoutes, `/groups/${GROUP_ID}/schedule`, { backend });
    await fireEvent.press(await screen.findByTestId('pay-round-1'));
    await fireEvent.press(await screen.findByTestId('confirm'));
    await pressPin(PIN);
    expect(await screen.findByText('Cette cotisation est déjà payée.')).toBeTruthy();
  });

  it('a lost quote answer is retried with the same Idempotency-Key', async () => {
    let first = true;
    const backend = groupBackend(started()).on('POST /contribution-quotes', () => {
      if (first) {
        first = false;
        return 'offline';
      }
      return { status: 201, body: contributionQuote };
    });
    await setup(allRoutes, `/groups/${GROUP_ID}/schedule`, { backend });
    await fireEvent.press(await screen.findByTestId('pay-round-1'));
    expect(await screen.findByText(/Pas de connexion/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('pay-round-1'));
    await screen.findByTestId('confirm');
    const keys = backend.calls
      .filter((c) => c.path === '/contribution-quotes')
      .map((c) => c.headers['Idempotency-Key']);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('a responsible proposes rules with the agreed order; during the cycle only the amount changes', async () => {
    const g = started();
    g.my_membership = { ...g.my_membership, role: 'RESPONSIBLE', is_responsible: true };
    const backend = groupBackend(g).on(`POST /groups/${GROUP_ID}/rule-versions`, () => ({
      status: 201,
      body: g,
    }));
    await setup(allRoutes, `/groups/${GROUP_ID}/rules`, { backend });
    expect(await screen.findByText(/seuls le montant et les conditions de sortie/)).toBeTruthy();
    expect(screen.queryByTestId('rules-frequency')).toBeNull();
    expect(screen.queryByTestId('order-up-1')).toBeNull();
    await fireEvent.changeText(screen.getByTestId('rules-amount'), '15000');
    await fireEvent.press(screen.getByTestId('rules-submit'));
    await waitFor(() =>
      expect(
        backend.calls.find((c) => c.path === `/groups/${GROUP_ID}/rule-versions`),
      ).toBeTruthy(),
    );
    const body = backend.calls.find((c) => c.path === `/groups/${GROUP_ID}/rule-versions`)!.body;
    expect(body).toEqual({
      contribution_minor: '15000',
      frequency: 'WEEKLY',
      start_date: '2026-11-29',
      exit_terms: rules().exit_terms,
      // Only the active members, in the order already accepted.
      payout_order: [AWA, ME],
    });
  });

  it('before the cycle, a responsible can reorder the beneficiaries', async () => {
    const g = group();
    g.my_membership = { ...g.my_membership, role: 'RESPONSIBLE', is_responsible: true };
    const backend = groupBackend(g).on(`POST /groups/${GROUP_ID}/rule-versions`, () => ({
      status: 201,
      body: g,
    }));
    await setup(allRoutes, `/groups/${GROUP_ID}/rules`, { backend });
    await fireEvent.changeText(await screen.findByTestId('rules-amount'), '5000');
    await fireEvent.press(screen.getByTestId('rules-frequency'));
    await fireEvent.changeText(screen.getByTestId('rules-start'), '2026-12-01');
    await fireEvent.changeText(
      screen.getByTestId('rules-exit'),
      'Sortie après avoir payé tous les tours restants.',
    );
    await fireEvent.press(screen.getByTestId('order-down-0'));
    await fireEvent.press(screen.getByTestId('rules-submit'));
    await waitFor(() =>
      expect(
        backend.calls.find((c) => c.path === `/groups/${GROUP_ID}/rule-versions`),
      ).toBeTruthy(),
    );
    expect(backend.calls.find((c) => c.path === `/groups/${GROUP_ID}/rule-versions`)!.body).toEqual(
      {
        contribution_minor: '5000',
        frequency: 'WEEKLY',
        start_date: '2026-12-01',
        exit_terms: 'Sortie après avoir payé tous les tours restants.',
        payout_order: [ME, AWA],
      },
    );
  });

  it('a member concerned approves a round swap', async () => {
    const proposal = (answered: boolean): DistributionProposal => ({
      distribution_proposal_id: PROPOSAL_ID,
      group_id: GROUP_ID,
      round_a: 2,
      round_b: 3,
      reason: 'Voyage en décembre',
      status: answered ? 'APPLIED' : 'PENDING',
      proposed_by_me: false,
      approvals: [
        { display_name: 'Marie K.', is_me: true, decision: answered ? 'APPROVE' : null },
        { display_name: 'Paul B.', is_me: false, decision: 'APPROVE' },
      ],
      can_answer: !answered,
      decided_at: null,
      created_at: new Date().toISOString(),
    });
    let answered = false;
    const backend = groupBackend(started())
      .on(`GET /groups/${GROUP_ID}/distribution-proposals`, () => ({
        status: 200,
        body: { proposals: [proposal(answered)] },
      }))
      .on(`POST /distribution-proposals/${PROPOSAL_ID}/approvals`, () => {
        answered = true;
        return { status: 201, body: proposal(true) };
      });
    await setup(allRoutes, `/groups/${GROUP_ID}/proposals`, { backend });
    expect(await screen.findByText('Échange des tours 2 et 3')).toBeTruthy();
    expect(screen.getByText('Marie K. (moi) : en attente')).toBeTruthy();
    // A member who is not a responsible cannot propose a swap.
    expect(screen.queryByTestId('swap-submit')).toBeNull();
    await fireEvent.press(screen.getByTestId(`approve-${PROPOSAL_ID}`));
    expect(
      backend.calls.find((c) => c.path === `/distribution-proposals/${PROPOSAL_ID}/approvals`)
        ?.body,
    ).toEqual({ decision: 'APPROVE' });
    expect(await screen.findByText('Appliquée')).toBeTruthy();
  });

  it('creates a group with my account and opens it', async () => {
    const backend = groupBackend(group()).on('POST /groups', () => ({
      status: 201,
      body: group(),
    }));
    await setup(allRoutes, '/groups/new', { backend });
    await fireEvent.changeText(await screen.findByTestId('group-name'), 'Tontine du quartier');
    await fireEvent.press(screen.getByTestId('group-create-submit'));
    expect(backend.calls.find((c) => c.method === 'POST' && c.path === '/groups')?.body).toEqual({
      name: 'Tontine du quartier',
      currency: 'XAF',
      payment_account_id: ACCOUNT_ID,
    });
    expect(await screen.findByText('Membres')).toBeTruthy();
  });
});
