import { fireEvent, screen } from 'expo-router/testing-library';
import type { SupportCase } from '../api/client';
import { FakeBackend, ORDER_ID } from './fake-backend';
import { setup } from './render';
import { allRoutes } from './routes';

const CASE_ID = '77777777-7777-4777-8777-777777777777';

function supportCase(patch: Partial<SupportCase> = {}): SupportCase {
  return {
    support_case_id: CASE_ID,
    reference: 'SC-ABCDEF1234',
    subject_kind: 'PAYMENT',
    subject_id: ORDER_ID,
    topic: 'STATUS',
    status: 'OPEN',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    closed_at: null,
    messages: [{ from: 'ME', body: 'Pas encore reçu', created_at: new Date().toISOString() }],
    never_asked: ['PIN', 'WITHDRAWAL_CODE', 'BACKUP_CODE'],
    response_time: { status: 'NOT_CONFIGURED', decision: 'DEC-17' },
    ...patch,
  };
}

describe('support from an operation (spec ch. 23)', () => {
  it('asks about a payment from its receipt, then answers support in the case', async () => {
    let current = supportCase();
    const backend = new FakeBackend()
      .on('POST /support-cases', () => ({ status: 201, body: current }))
      .on(`GET /support-cases/${CASE_ID}`, () => ({ status: 200, body: current }))
      .on(`POST /support-cases/${CASE_ID}/messages`, () => {
        current = supportCase({
          status: 'IN_PROGRESS',
          messages: [
            ...current.messages,
            { from: 'ME', body: 'Il confirme', created_at: new Date().toISOString() },
          ],
        });
        return { status: 201, body: current };
      });
    await setup(allRoutes, `/receipt/${ORDER_ID}`, { backend });
    await fireEvent.press(await screen.findByTestId('ask-support'));
    expect(await screen.findByText('À propos de ce paiement.')).toBeTruthy();
    expect(screen.getByText(/ne demande jamais votre PIN/)).toBeTruthy();
    await fireEvent.changeText(screen.getByTestId('support-message'), 'Pas encore reçu');
    await fireEvent.press(screen.getByTestId('support-send'));
    expect(await screen.findByTestId('support-status')).toBeTruthy();
    expect(screen.getByText(/SC-ABCDEF1234/)).toBeTruthy();

    const open = backend.calls.find((c) => c.method === 'POST' && c.path === '/support-cases');
    expect(open?.body).toEqual({
      subject_kind: 'PAYMENT',
      subject_id: ORDER_ID,
      topic: 'STATUS',
      message: 'Pas encore reçu',
    });

    await fireEvent.changeText(screen.getByTestId('support-reply'), 'Il confirme');
    await fireEvent.press(screen.getByTestId('support-reply-send'));
    expect(await screen.findByText(/le support s’en occupe/)).toBeTruthy();
  });

  it('a closed case takes no more answers', async () => {
    const backend = new FakeBackend().on(`GET /support-cases/${CASE_ID}`, () => ({
      status: 200,
      body: supportCase({ status: 'CLOSED', closed_at: new Date().toISOString() }),
    }));
    await setup(allRoutes, `/support/${CASE_ID}`, { backend });
    expect(await screen.findByText(/close$/)).toBeTruthy();
    expect(screen.queryByTestId('support-reply')).toBeNull();
  });
});
