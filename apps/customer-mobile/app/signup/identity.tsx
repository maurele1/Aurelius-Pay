import { useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import type { RegistrationStatus } from '../../src/api/client';
import { useServices } from '../../src/services';
import { Button, Field, Notice, Screen } from '@aurelius/ui/src/components';
import { useErrorText } from '@aurelius/ui/src/state';

const DOCUMENTS = ['NATIONAL_ID', 'PASSPORT', 'RESIDENCE_PERMIT'] as const;

/** Identity (spec ch. 5): checked by the SIMULATED KYC connector for now (DEC-07). */
export default function Identity() {
  const { t } = useTranslation();
  const { api, settings } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const [form, setForm] = useState({
    given_name: '',
    family_name: '',
    birth_date: '',
    document_number: '',
  });
  const [doc, setDoc] = useState<(typeof DOCUMENTS)[number]>('NATIONAL_ID');
  const [status, setStatus] = useState<RegistrationStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof form) => (v: string) => setForm((f) => ({ ...f, [k]: v }));

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const id = await settings.get('registration-id');
      if (!id) throw new Error('no registration');
      const res = await api.submitIdentity(id, { ...form, document_type: doc });
      setStatus(res);
      if (res.next_step === 'CREATE_PIN') router.replace('/signup/pin');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('identity.title')}>
      <Field
        label={t('identity.givenName')}
        value={form.given_name}
        onChangeText={set('given_name')}
      />
      <Field
        label={t('identity.familyName')}
        value={form.family_name}
        onChangeText={set('family_name')}
      />
      <Field
        label={t('identity.birthDate')}
        value={form.birth_date}
        onChangeText={set('birth_date')}
        keyboardType="numbers-and-punctuation"
      />
      <View style={{ gap: 8 }}>
        {DOCUMENTS.map((d) => (
          <Button
            key={d}
            label={t(`identity.${d}`)}
            onPress={() => setDoc(d)}
            variant={doc === d ? 'primary' : 'secondary'}
          />
        ))}
      </View>
      <Field
        label={t('identity.documentNumber')}
        value={form.document_number}
        onChangeText={set('document_number')}
        autoCapitalize="characters"
      />
      <Notice>{t('identity.simulatedKyc')}</Notice>
      {status?.next_step === 'WAIT_FOR_VERIFICATION' ? (
        <Notice>{t('identity.pending')}</Notice>
      ) : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Button
        label={t('identity.submit')}
        onPress={() => void submit()}
        disabled={busy || Object.values(form).some((v) => !v.trim())}
        testID="submit-identity"
      />
    </Screen>
  );
}
