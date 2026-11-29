import { fireEvent, screen } from 'expo-router/testing-library';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { FakeBackend, TILL_ID, WITHDRAWAL_ID, withdrawal } from './fake-backend';
import { setup } from './render';
import { allRoutes } from './routes';

/** The server's withdrawal moves on with each step, as services/api does. */
function counter(backend: FakeBackend) {
  let state = withdrawal('FUNDS_RESERVED');
  backend
    .on(`GET /cash-operations/${WITHDRAWAL_ID}`, () => ({ status: 200, body: state }))
    .on(`POST /cash-operations/${WITHDRAWAL_ID}/accept`, () => {
      state = withdrawal('ACCEPTED');
      return { status: 200, body: state };
    })
    .on(`POST /cash-operations/${WITHDRAWAL_ID}/delivery-start`, () => {
      state = withdrawal('DELIVERY_IN_PROGRESS');
      return { status: 200, body: state };
    })
    .on(`POST /cash-operations/${WITHDRAWAL_ID}/delivery-confirm`, () => {
      state = withdrawal('COMPLETED');
      return { status: 200, body: state };
    })
    .on('POST /disputes', () => {
      state = withdrawal('DISPUTED', { dispute_reference: 'DS-ABCDEF1234' });
      return { status: 201, body: { dispute_id: 'd', reference: 'DS-ABCDEF1234' } };
    });
  return backend;
}

async function openWithdrawal(backend: FakeBackend) {
  const ctx = await setup(allRoutes, '/till', { backend });
  await fireEvent.press(await screen.findByTestId('go-withdrawal'));
  await fireEvent.press(await screen.findByTestId(`withdrawal-${WITHDRAWAL_ID}`));
  expect(await screen.findByTestId('customer-name')).toBeTruthy();
  return ctx;
}

describe('cash withdrawal at the counter', () => {
  it('checks the code at this till, hands over, then confirms: the customer is debited then', async () => {
    const backend = counter(new FakeBackend());
    await openWithdrawal(backend);
    expect(screen.getByText('Paul B.')).toBeTruthy();
    expect(screen.getByText('20 000 FCFA')).toBeTruthy();
    await fireEvent.changeText(screen.getByTestId('withdrawal-code'), '1234 5678');
    await fireEvent.press(screen.getByTestId('withdrawal-accept'));
    expect(await screen.findByText('Code validé')).toBeTruthy();
    expect(backend.callsTo(`POST /cash-operations/${WITHDRAWAL_ID}/accept`)[0]!.body).toEqual({
      till_id: TILL_ID,
      withdrawal_code: '12345678',
    });

    await fireEvent.press(screen.getByTestId('delivery-start'));
    expect(await screen.findByText('Remise en cours')).toBeTruthy();
    expect(screen.getByText(/Ne remets jamais l’argent une seconde fois/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('delivery-confirm'));
    expect(await screen.findByText('Retrait terminé')).toBeTruthy();
    expect(
      backend.callsTo(`POST /cash-operations/${WITHDRAWAL_ID}/delivery-confirm`)[0]!.body,
    ).toEqual({ cash_handed_over: true });
    // The code went to acceptance only, and is not on screen afterwards.
    expect(JSON.stringify(screen.toJSON())).not.toContain('12345678');
  });

  it('says how many attempts are left after a wrong code, and when the withdrawal is cancelled', async () => {
    const backend = new FakeBackend();
    let left = 2;
    backend.on(`POST /cash-operations/${WITHDRAWAL_ID}/accept`, () => {
      left -= 1;
      return backend.error('VALIDATION_FAILED', 422, {
        reason: 'WITHDRAWAL_CODE_INVALID',
        attempts_left: left,
      });
    });
    await openWithdrawal(backend);
    await fireEvent.changeText(screen.getByTestId('withdrawal-code'), '00000000');
    await fireEvent.press(screen.getByTestId('withdrawal-accept'));
    expect(await screen.findByText('Code incorrect. Essais restants : 1.')).toBeTruthy();
    backend.on(`GET /cash-operations/${WITHDRAWAL_ID}`, () => ({
      status: 200,
      body: withdrawal('CANCELLED'),
    }));
    await fireEvent.changeText(screen.getByTestId('withdrawal-code'), '00000001');
    await fireEvent.press(screen.getByTestId('withdrawal-accept'));
    expect(await screen.findByText(/le retrait est annulé/)).toBeTruthy();
    expect(await screen.findByText('Retrait annulé')).toBeTruthy();
  });

  it('engages nothing when the till lacks the cash (TC-C02)', async () => {
    const backend = new FakeBackend();
    backend.on(`POST /cash-operations/${WITHDRAWAL_ID}/accept`, () =>
      backend.error('AGENT_UNAVAILABLE', 422, { reason: 'AGENT_CASH' }),
    );
    await openWithdrawal(backend);
    await fireEvent.changeText(screen.getByTestId('withdrawal-code'), '12345678');
    await fireEvent.press(screen.getByTestId('withdrawal-accept'));
    expect(await screen.findByText(/n’a pas assez d’espèces/)).toBeTruthy();
  });

  it('reports a doubtful handover as a case; the funds stay reserved (TC-C04)', async () => {
    const backend = counter(new FakeBackend());
    await openWithdrawal(backend);
    await fireEvent.changeText(screen.getByTestId('withdrawal-code'), '12345678');
    await fireEvent.press(screen.getByTestId('withdrawal-accept'));
    await fireEvent.press(await screen.findByTestId('delivery-start'));
    await fireEvent.press(await screen.findByTestId('report'));
    await fireEvent.changeText(
      screen.getByTestId('report-note'),
      'Coupure de courant pendant le comptage',
    );
    await fireEvent.press(screen.getByTestId('report-send'));
    expect(await screen.findByText('Retrait en litige')).toBeTruthy();
    expect(screen.getByText(/Dossier DS-ABCDEF1234 ouvert/)).toBeTruthy();
    expect(screen.queryByTestId('delivery-confirm')).toBeNull();
    const report = backend.callsTo('POST /disputes')[0]!;
    expect(report.body).toEqual({
      category: 'CASH_DELIVERY_UNCERTAIN',
      cash_operation_id: WITHDRAWAL_ID,
      description: 'Coupure de courant pendant le comptage',
    });
    expect(report.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('a disputed withdrawal answers CASH_DELIVERY_UNCERTAIN: no cash is handed over', async () => {
    const backend = new FakeBackend()
      .on(`GET /cash-operations/${WITHDRAWAL_ID}`, () => ({
        status: 200,
        body: withdrawal('DELIVERY_IN_PROGRESS'),
      }))
      .on(`POST /cash-operations/${WITHDRAWAL_ID}/delivery-confirm`, () =>
        backend.error('CASH_DELIVERY_UNCERTAIN', 409, { dispute_reference: 'DS-ABCDEF1234' }),
      );
    await setup(allRoutes, `/operation/${WITHDRAWAL_ID}`, { backend });
    await fireEvent.press(await screen.findByTestId('delivery-confirm'));
    expect(await screen.findByText(/Ne remets pas d’espèces/)).toBeTruthy();
  });

  it('scans the QR once; after a refusal it waits before scanning again', async () => {
    jest
      .mocked(useCameraPermissions)
      .mockReturnValue([
        { granted: true, canAskAgain: true } as never,
        jest.fn(),
        jest.fn(),
      ] as never);
    let onScan: ((e: { data: string }) => void) | undefined;
    jest.mocked(CameraView).mockImplementation(((props: { onBarcodeScanned: typeof onScan }) => {
      onScan = props.onBarcodeScanned;
      return null;
    }) as never);
    const backend = new FakeBackend();
    backend.on(`POST /cash-operations/${WITHDRAWAL_ID}/accept`, () =>
      backend.error('AGENT_UNAVAILABLE', 422, { reason: 'AGENT_CASH' }),
    );
    await setup(allRoutes, '/withdrawal/scan', { backend });
    await screen.findByText('Scanner le QR du client');
    const qr = `aurelius-wd:v1:${WITHDRAWAL_ID}:12345678`;
    onScan!({ data: qr });
    expect(await screen.findByText(/n’a pas assez d’espèces/)).toBeTruthy();
    onScan!({ data: qr });
    onScan!({ data: qr });
    expect(backend.callsTo(`POST /cash-operations/${WITHDRAWAL_ID}/accept`)).toHaveLength(1);
    expect(backend.callsTo(`POST /cash-operations/${WITHDRAWAL_ID}/accept`)[0]!.body).toEqual({
      till_id: TILL_ID,
      withdrawal_code: '12345678',
    });
  });
});
