import { useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useServices } from '../../../src/services';
import { Body, Button, Field, Notice, Screen } from '@aurelius/ui/src/components';
import { useErrorText } from '@aurelius/ui/src/state';

/** A responsible invites a person by their AURELIUS number, before the cycle starts. */
export default function Invite() {
  const { t } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const { id } = useLocalSearchParams<{ id: string }>();
  const [number, setNumber] = useState('');
  const [role, setRole] = useState<'MEMBER' | 'RESPONSIBLE'>('MEMBER');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const send = async () => {
    setBusy(true);
    setError(null);
    setDone(false);
    try {
      await api.inviteToGroup(id, number.replace(/\s+/g, '').toUpperCase(), role);
      setDone(true);
      setNumber('');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('groups.invite')}>
      <Body muted>{t('groups.inviteBody')}</Body>
      <Field
        label={t('groups.accountNumber')}
        value={number}
        onChangeText={setNumber}
        autoCapitalize="characters"
        testID="invite-number"
      />
      <Button
        label={role === 'MEMBER' ? t('groups.inviteAsMember') : t('groups.inviteAsResponsible')}
        variant="secondary"
        onPress={() => setRole((r) => (r === 'MEMBER' ? 'RESPONSIBLE' : 'MEMBER'))}
        testID="invite-role"
      />
      {error ? <Notice tone="error">{error}</Notice> : null}
      {done ? <Notice>{t('groups.inviteSent')}</Notice> : null}
      <Button
        label={t('groups.inviteAction')}
        onPress={() => void send()}
        disabled={busy || number.trim().length < 10}
        testID="invite-submit"
      />
      <Button
        label={t('common.back')}
        variant="secondary"
        onPress={() => router.replace({ pathname: '/groups/[id]', params: { id } })}
      />
    </Screen>
  );
}
