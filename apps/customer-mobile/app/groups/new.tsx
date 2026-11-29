import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Account } from '../../src/api/client';
import { useServices } from '../../src/services';
import { useAccount } from '../../src/state/account';
import { Body, Button, Field, Notice, Screen } from '@aurelius/ui/src/components';
import { StateView, useErrorText } from '@aurelius/ui/src/state';

/** A new rotating tontine; I am its first responsible and pay and receive on my account. */
export default function NewGroup() {
  const { t } = useTranslation();
  const account = useAccount();
  return (
    <Screen title={t('groups.create')}>
      <Body muted>{t('groups.createBody')}</Body>
      <StateView resource={account} emptyText={t('identity.pending')}>
        {(a) => <CreateForm account={a!} />}
      </StateView>
    </Screen>
  );
}

function CreateForm({ account }: { account: Account }) {
  const { t } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const g = await api.createGroup(name.trim(), account.currency, account.id);
      router.replace({ pathname: '/groups/[id]', params: { id: g.group_id } });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Field label={t('groups.name')} value={name} onChangeText={setName} testID="group-name" />
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Button
        label={t('groups.createAction')}
        onPress={() => void create()}
        disabled={busy || name.trim().length < 2}
        testID="group-create-submit"
      />
    </>
  );
}
