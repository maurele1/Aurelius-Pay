'use client';

import { useState } from 'react';
import type { NewOpsRequest, StaffMember, StaffRole } from '../../src/api/client';
import { useI18n } from '../../src/i18n';
import { useServices } from '../../src/services';
import { Field, Notice, Page, useErrorText, useSignedIn, useStepUp } from '../../src/ui/components';
import { StateView } from '../../src/ui/state';
import { useResource } from '../../src/ui/use-resource';

const ROLES: StaffRole[] = ['SUPPORT', 'COMPLIANCE', 'FRAUD', 'FINANCE', 'AUDITOR', 'ACCESS_ADMIN'];

/**
 * Staff and their roles. An access administrator prepares enrollments and changes; each one is a
 * two-person request that another administrator approves on the requests page.
 */
export default function StaffPage() {
  const { t } = useI18n();
  const { api } = useServices();
  const signedIn = useSignedIn();
  const { res, reload } = useResource(
    async () => ({ me: await api.me(), staff: (await api.staff()).staff }),
    [api],
  );
  if (!signedIn) return null;

  return (
    <Page title={t('staff.title')} nav>
      <StateView res={res} onRetry={reload}>
        {({ me, staff }) => (
          <>
            {staff.length === 0 ? (
              <p data-testid="state-empty">{t('staff.empty')}</p>
            ) : (
              <StaffTable staff={staff} />
            )}
            {me.roles.includes('ACCESS_ADMIN') ? (
              <>
                <EnrollForm />
                <ChangeForm staff={staff.filter((s) => !s.is_me && s.status !== 'SUSPENDED')} />
              </>
            ) : (
              <p className="notice info">{t('staff.readOnly')}</p>
            )}
          </>
        )}
      </StateView>
    </Page>
  );
}

function StaffTable({ staff }: { staff: StaffMember[] }) {
  const { t } = useI18n();
  return (
    <table data-testid="staff-table">
      <thead>
        <tr>
          <th>{t('staff.name')}</th>
          <th>{t('staff.status')}</th>
          <th>{t('staff.roles')}</th>
        </tr>
      </thead>
      <tbody>
        {staff.map((s) => (
          <tr key={s.staff_user_id}>
            <td>
              {s.display_name} {s.is_me ? t('staff.me') : null}
              {s.linked_customer ? <div className="notice info">{t('staff.linked')}</div> : null}
            </td>
            <td>{t(`staff.statuses.${s.status}`)}</td>
            <td>{s.roles.map((r) => t(`roles.${r}`)).join(', ')}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Submits a request after a fresh passkey check; shows the outcome or the refusal reason. */
function useSubmit() {
  const { api } = useServices();
  const stepUp = useStepUp();
  const errorText = useErrorText();
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const submit = async (input: NewOpsRequest, done: () => void) => {
    setBusy(true);
    setNotice(null);
    try {
      await stepUp(() => api.createRequest(input));
      setNotice({ tone: 'info', text: t('staff.prepared') });
      done();
    } catch (e) {
      setNotice({ tone: 'error', text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };
  return { busy, notice, submit };
}

function EnrollForm() {
  const { t } = useI18n();
  const { busy, notice, submit } = useSubmit();
  const [name, setName] = useState('');
  const [roles, setRoles] = useState<StaffRole[]>([]);
  const [language, setLanguage] = useState<'fr' | 'en'>('fr');
  const [account, setAccount] = useState('');
  const [reason, setReason] = useState('');
  const ok = name.trim().length >= 2 && roles.length > 0 && reason.trim().length >= 5;

  return (
    <section className="card" data-testid="enroll-form">
      <h2>{t('staff.enrollTitle')}</h2>
      {notice ? <Notice tone={notice.tone}>{notice.text}</Notice> : null}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit(
            {
              kind: 'STAFF_ENROLLMENT',
              reason: reason.trim(),
              display_name: name.trim(),
              roles,
              language,
              ...(account.trim() ? { customer_account_number: account.trim() } : {}),
            },
            () => {
              setName('');
              setRoles([]);
              setAccount('');
              setReason('');
            },
          );
        }}
      >
        <Field label={t('staff.displayName')} name="display_name" value={name} onChange={setName} />
        <fieldset>
          <legend>{t('staff.roles')}</legend>
          {ROLES.map((r) => (
            <label key={r} className="check">
              <input
                type="checkbox"
                name={`role-${r}`}
                checked={roles.includes(r)}
                onChange={(e) =>
                  setRoles(e.target.checked ? [...roles, r] : roles.filter((x) => x !== r))
                }
              />{' '}
              {t(`roles.${r}`)}
            </label>
          ))}
        </fieldset>
        <label className="field">
          <span>{t('staff.language')}</span>
          <select
            name="language"
            value={language}
            onChange={(e) => setLanguage(e.target.value as 'fr' | 'en')}
          >
            <option value="fr">{t('staff.languages.fr')}</option>
            <option value="en">{t('staff.languages.en')}</option>
          </select>
        </label>
        <Field
          label={t('staff.customerAccount')}
          name="customer_account_number"
          value={account}
          onChange={setAccount}
        />
        <Field label={t('staff.reason')} name="reason" value={reason} onChange={setReason} />
        <button type="submit" disabled={busy || !ok}>
          {t('staff.submit')}
        </button>
      </form>
    </section>
  );
}

type Change = 'ROLE_GRANT' | 'ROLE_REVOKE' | 'STAFF_SUSPEND';

function ChangeForm({ staff }: { staff: StaffMember[] }) {
  const { t } = useI18n();
  const { busy, notice, submit } = useSubmit();
  const [member, setMember] = useState('');
  const [action, setAction] = useState<Change>('ROLE_GRANT');
  const [role, setRole] = useState<StaffRole>('SUPPORT');
  const [reason, setReason] = useState('');
  if (staff.length === 0) return null;
  const ok = member !== '' && reason.trim().length >= 5;

  return (
    <section className="card" data-testid="change-form">
      <h2>{t('staff.changeTitle')}</h2>
      {notice ? <Notice tone={notice.tone}>{notice.text}</Notice> : null}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const base = { reason: reason.trim(), staff_user_id: member };
          void submit(
            action === 'STAFF_SUSPEND'
              ? { kind: action, ...base }
              : { kind: action, ...base, role },
            () => setReason(''),
          );
        }}
      >
        <label className="field">
          <span>{t('staff.member')}</span>
          <select name="member" value={member} onChange={(e) => setMember(e.target.value)}>
            <option value="">—</option>
            {staff.map((s) => (
              <option key={s.staff_user_id} value={s.staff_user_id}>
                {s.display_name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{t('staff.action')}</span>
          <select
            name="action"
            value={action}
            onChange={(e) => setAction(e.target.value as Change)}
          >
            {(['ROLE_GRANT', 'ROLE_REVOKE', 'STAFF_SUSPEND'] as const).map((a) => (
              <option key={a} value={a}>
                {t(`staff.actions.${a}`)}
              </option>
            ))}
          </select>
        </label>
        {action === 'STAFF_SUSPEND' ? null : (
          <label className="field">
            <span>{t('staff.role')}</span>
            <select name="role" value={role} onChange={(e) => setRole(e.target.value as StaffRole)}>
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {t(`roles.${r}`)}
                </option>
              ))}
            </select>
          </label>
        )}
        <Field label={t('staff.reason')} name="reason" value={reason} onChange={setReason} />
        <button type="submit" disabled={busy || !ok}>
          {t('staff.submit')}
        </button>
      </form>
    </section>
  );
}
