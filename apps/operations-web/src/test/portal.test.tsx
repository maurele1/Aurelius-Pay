import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import EnrollPage from '../../app/enroll/page';
import HomePage from '../../app/home/page';
import LoginPage from '../../app/page';
import RequestsPage from '../../app/requests/page';
import StaffPage from '../../app/staff/page';
import { keysOf } from '../i18n';
import { en } from '../i18n/en';
import { fr } from '../i18n/fr';
import { errorReply, fakeApi, fakePasskey, renderPage, signIn, tokens } from './fake';
import { router } from './setup';

const ME = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const NEW = '33333333-3333-4333-8333-333333333333';
const REQ = '44444444-4444-4444-8444-444444444444';

const me = (roles: string[] = ['ACCESS_ADMIN']) => ({
  status: 200,
  body: { staff_user_id: ME, display_name: 'Awa Admin', roles, simulation: true },
});
const member = (id: string, name: string, patch: Record<string, unknown> = {}) => ({
  staff_user_id: id,
  display_name: name,
  status: 'ACTIVE',
  roles: ['ACCESS_ADMIN'],
  is_me: id === ME,
  linked_customer: false,
  created_at: '2026-11-29T10:00:00Z',
  activated_at: '2026-11-29T10:05:00Z',
  ...patch,
});
const ref = (id: string, name: string) => ({
  staff_user_id: id,
  display_name: name,
  is_me: id === ME,
});
const request = (patch: Record<string, unknown> = {}) => ({
  request_id: REQ,
  kind: 'STAFF_ENROLLMENT',
  status: 'PENDING',
  reason: 'Nouvelle recrue support',
  payload: { roles: ['SUPPORT'], display_name: 'Nina Support' },
  subject: ref(NEW, 'Nina Support'),
  initiated_by: ref(OTHER, 'Bruno Admin'),
  decided_by: null,
  decided_at: null,
  decision_note: null,
  approver_role: 'ACCESS_ADMIN',
  can_decide: true,
  can_cancel: false,
  expires_at: '2026-12-06T10:00:00Z',
  created_at: '2026-11-29T10:00:00Z',
  ...patch,
});

describe('operations portal', () => {
  it('has the same keys in French and English', () => {
    expect(keysOf(en).sort()).toEqual(keysOf(fr).sort());
  });

  it('signs in with the passkey and shows the simulation banner', async () => {
    const { api } = fakeApi({
      'POST /auth/passkeys/login-options': () => ({
        status: 200,
        body: { challenge_id: 'c', options: {} },
      }),
      'POST /auth/passkeys/login': () => tokens(),
    });
    renderPage(<LoginPage />, api);
    expect(screen.getByTestId('simulation-banner')).toBeTruthy();
    fireEvent.click(screen.getByTestId('login'));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/home'));
  });

  it('a customer passkey is refused at sign-in', async () => {
    const { api } = fakeApi({
      'POST /auth/passkeys/login-options': () => ({
        status: 200,
        body: { challenge_id: 'c', options: {} },
      }),
      'POST /auth/passkeys/login': () => errorReply('AUTHENTICATION_REQUIRED', 401),
    });
    renderPage(<LoginPage />, api);
    fireEvent.click(screen.getByTestId('login'));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(router.push).not.toHaveBeenCalled();
  });

  it('enrolls with a code: this computer creates its own passkey', async () => {
    const passkey = fakePasskey();
    const { api, calls } = fakeApi({
      'POST /auth/device-links/redeem': () => ({
        status: 200,
        body: { link_token: 'lnk_x', expires_at: '2026-11-29T10:05:00Z' },
      }),
      'POST /auth/passkeys/registration-options': () => ({
        status: 200,
        body: { challenge_id: 'c', options: {} },
      }),
      'POST /auth/passkeys/register': () => ({
        status: 201,
        body: { credential_id: 'x', session: tokens().body },
      }),
    });
    renderPage(<EnrollPage />, api, { passkey });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'ABCDE-FGHJK' } });
    fireEvent.click(screen.getByRole('button', { name: fr.enroll.submit }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/home'));
    expect(passkey.create).toHaveBeenCalled();
    expect(calls.find((c) => c.key === 'POST /auth/passkeys/register')!.headers).toMatchObject({
      Authorization: 'Bearer lnk_x',
    });
  });

  it('an expired enrollment code says so', async () => {
    const { api } = fakeApi({
      'POST /auth/device-links/redeem': () => errorReply('AUTHENTICATION_REQUIRED', 401),
    });
    renderPage(<EnrollPage />, api);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'ABCDE-FGHJK' } });
    fireEvent.click(screen.getByRole('button', { name: fr.enroll.submit }));
    expect((await screen.findByRole('alert')).textContent).toBe(fr.enroll.invalid);
  });

  it('goes back to sign-in without a session', () => {
    const { api } = fakeApi({});
    renderPage(<HomePage />, api);
    expect(router.replace).toHaveBeenCalledWith('/');
  });

  it('home lists my roles and the tools they open', async () => {
    const { api } = fakeApi({
      'POST /auth/passkeys/login': () => tokens(),
      'GET /ops/me': () => me(),
    });
    await signIn(api);
    renderPage(<HomePage />, api, { language: 'en' });
    expect((await screen.findByTestId('my-roles')).textContent).toContain('Access administration');
    expect(screen.getByText(en.home.accessAdmin)).toBeTruthy();
  });

  it('a suspended or removed staff member sees the access-denied state', async () => {
    const { api } = fakeApi({
      'POST /auth/passkeys/login': () => tokens(),
      'GET /ops/me': () => errorReply('PERMISSION_DENIED', 403),
    });
    await signIn(api);
    renderPage(<HomePage />, api);
    expect(await screen.findByTestId('state-denied')).toBeTruthy();
  });

  it('shows the offline state with a retry', async () => {
    const { api } = fakeApi({
      'POST /auth/passkeys/login': () => tokens(),
      'GET /ops/me': () => 'offline',
    });
    await signIn(api);
    renderPage(<HomePage />, api);
    expect(await screen.findByTestId('state-offline')).toBeTruthy();
  });

  it('an auditor sees the staff list read only', async () => {
    const { api } = fakeApi({
      'POST /auth/passkeys/login': () => tokens(),
      'GET /ops/me': () => me(['AUDITOR']),
      'GET /ops/staff': () => ({ status: 200, body: { staff: [member(ME, 'Awa Admin')] } }),
    });
    await signIn(api);
    renderPage(<StaffPage />, api);
    expect(await screen.findByTestId('staff-table')).toBeTruthy();
    expect(screen.queryByTestId('enroll-form')).toBeNull();
    expect(screen.getByText(fr.staff.readOnly)).toBeTruthy();
  });

  it('prepares an enrollment after a fresh passkey check and shows a refusal reason', async () => {
    const passkey = fakePasskey();
    let n = 0;
    const { api, calls } = fakeApi({
      'POST /auth/passkeys/login-options': () => ({
        status: 200,
        body: { challenge_id: 'c', options: {} },
      }),
      'POST /auth/passkeys/login': () => tokens(),
      'GET /ops/me': () => me(),
      'GET /ops/staff': () => ({
        status: 200,
        body: { staff: [member(ME, 'Awa Admin'), member(OTHER, 'Bruno Admin')] },
      }),
      'POST /ops/requests': () => {
        n += 1;
        if (n === 1) return errorReply('ADDITIONAL_VERIFICATION_REQUIRED', 403);
        if (n === 2) return { status: 201, body: request({ can_decide: false, can_cancel: true }) };
        return {
          status: 400,
          body: {
            error: {
              code: 'VALIDATION_FAILED',
              message: 'x',
              details: { reason: 'ROLE_CONFLICT' },
            },
          },
        };
      },
    });
    await signIn(api);
    renderPage(<StaffPage />, api, { passkey });
    const form = await screen.findByTestId('enroll-form');
    const fill = () => {
      fireEvent.change(form.querySelector('input[name="display_name"]')!, {
        target: { value: 'Nina Support' },
      });
      fireEvent.click(form.querySelector('input[name="role-SUPPORT"]')!);
      fireEvent.change(form.querySelector('input[name="reason"]')!, {
        target: { value: 'Nouvelle recrue support' },
      });
      fireEvent.click(form.querySelector('button[type="submit"]')!);
    };
    fill();
    expect(await screen.findByText(fr.staff.prepared)).toBeTruthy();
    expect(passkey.get).toHaveBeenCalledTimes(1);
    expect(calls.filter((c) => c.key === 'POST /ops/requests')[1]!.body).toEqual({
      kind: 'STAFF_ENROLLMENT',
      reason: 'Nouvelle recrue support',
      display_name: 'Nina Support',
      roles: ['SUPPORT'],
      language: 'fr',
    });
    fill();
    expect((await screen.findByRole('alert')).textContent).toBe(fr.reasons.ROLE_CONFLICT);
  });

  it('approves an enrollment and shows its code once', async () => {
    let decided = false;
    const { api, calls } = fakeApi({
      'POST /auth/passkeys/login': () => tokens(),
      'GET /ops/requests?status=PENDING': () => ({
        status: 200,
        body: { requests: decided ? [] : [request()] },
      }),
      [`POST /ops/requests/${REQ}/decisions`]: () => {
        decided = true;
        return {
          status: 201,
          body: {
            ...request({ status: 'APPROVED', can_decide: false, decided_by: ref(ME, 'Awa Admin') }),
            enrollment_code: 'ABCDE-FGHJK',
            enrollment_code_expires_at: '2026-11-30T10:00:00Z',
          },
        };
      },
    });
    await signIn(api);
    renderPage(<RequestsPage />, api);
    fireEvent.click(await screen.findByRole('button', { name: fr.requests.approve }));
    expect((await screen.findByTestId('enrollment-code')).textContent).toContain('ABCDE-FGHJK');
    expect(calls.find((c) => c.key.endsWith('/decisions'))!.body).toEqual({ decision: 'APPROVE' });
    expect(await screen.findByTestId('state-empty')).toBeTruthy();
  });

  it('my own request has no approve button, only cancel; LAST_ADMINS is explained', async () => {
    const { api } = fakeApi({
      'POST /auth/passkeys/login': () => tokens(),
      'GET /ops/requests?status=PENDING': () => ({
        status: 200,
        body: {
          requests: [
            request({ initiated_by: ref(ME, 'Awa Admin'), can_decide: false, can_cancel: true }),
          ],
        },
      }),
      [`POST /ops/requests/${REQ}/cancel`]: () => ({
        status: 409,
        body: { error: { code: 'CONFLICT', message: 'x', details: { reason: 'LAST_ADMINS' } } },
      }),
    });
    await signIn(api);
    renderPage(<RequestsPage />, api);
    await screen.findByRole('button', { name: fr.requests.cancel });
    expect(screen.queryByRole('button', { name: fr.requests.approve })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: fr.requests.cancel }));
    expect((await screen.findByRole('alert')).textContent).toBe(fr.reasons.LAST_ADMINS);
  });
});
