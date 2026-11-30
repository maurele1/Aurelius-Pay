import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Share, View } from 'react-native';
import { isAppError } from '@aurelius/ui/src/api/errors';
import { PasskeyCancelled } from '@aurelius/security/src/passkey';
import { useServices } from '../../src/services';
import { Body, Button, Field, Heading, Notice, Screen } from '@aurelius/ui/src/components';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';

type Kind = 'RECTIFICATION' | 'ERASURE';

/**
 * My data (spec ch. 21; ADR-0016): download everything held about me, and ask for a correction or
 * an erasure. An erasure never removes what the law requires to keep; the answer says so.
 */
export default function MyData() {
  const { t, i18n } = useTranslation();
  const { api, passkey } = useServices();
  const errorText = useErrorText();
  const requests = useResource(
    async () => (await api.dataRequests()).requests,
    [api],
    (r) => r.length === 0,
  );
  const [kind, setKind] = useState<Kind>('RECTIFICATION');
  const [details, setDetails] = useState('');
  const [busy, setBusy] = useState(false);
  const [needPasskey, setNeedPasskey] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  const fail = (e: unknown) => {
    if (isAppError(e) && e.code === 'ADDITIONAL_VERIFICATION_REQUIRED') setNeedPasskey(true);
    setMessage({ text: errorText(e), error: true });
  };

  const download = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const data = await api.exportData();
      // The file stays on the phone: the system share sheet lets the customer save or send it.
      await Share.share({ title: t('myData.fileTitle'), message: JSON.stringify(data, null, 2) });
      setMessage({ text: t('myData.exported'), error: false });
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const confirmPasskey = async () => {
    setBusy(true);
    try {
      const opts = await api.loginOptions();
      await api.login(opts.challenge_id, await passkey.get(opts.options));
      setNeedPasskey(false);
      setMessage(null);
    } catch (e) {
      setMessage({
        text: e instanceof PasskeyCancelled ? t('passkey.cancelled') : errorText(e),
        error: true,
      });
    } finally {
      setBusy(false);
    }
  };

  const send = async () => {
    setBusy(true);
    setMessage(null);
    try {
      await api.createDataRequest(kind, details.trim());
      setDetails('');
      setMessage({ text: t('myData.sent'), error: false });
      requests.reload();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('myData.title')}>
      {message ? <Notice tone={message.error ? 'error' : 'info'}>{message.text}</Notice> : null}
      <Body>{t('myData.exportBody')}</Body>
      {needPasskey ? (
        <Button
          label={t('send.stepUpAction')}
          onPress={() => void confirmPasskey()}
          disabled={busy}
        />
      ) : (
        <Button
          label={t('myData.export')}
          onPress={() => void download()}
          disabled={busy}
          testID="data-export"
        />
      )}
      <Heading>{t('myData.requestTitle')}</Heading>
      <Body muted>{t('myData.requestBody')}</Body>
      <View style={{ flexDirection: 'row', gap: 8 }}>
        {(['RECTIFICATION', 'ERASURE'] as const).map((k) => (
          <Button
            key={k}
            label={t(`myData.kinds.${k}`)}
            variant={k === kind ? 'primary' : 'secondary'}
            onPress={() => setKind(k)}
            testID={`kind-${k}`}
          />
        ))}
      </View>
      <Field
        label={t('myData.details')}
        value={details}
        onChangeText={setDetails}
        multiline
        maxLength={1000}
        testID="data-details"
      />
      <Button
        label={t('myData.send')}
        onPress={() => void send()}
        disabled={busy || details.trim().length < 3}
        testID="data-send"
      />
      <Heading>{t('myData.history')}</Heading>
      <StateView resource={requests} emptyText={t('myData.none')}>
        {(list) => (
          <View style={{ gap: 12 }}>
            {list.map((r) => (
              <View key={r.id} style={{ gap: 4 }} testID={`request-${r.reference}`}>
                <Body>
                  {`${r.reference} · ${t(`myData.kinds.${r.kind}`)} · ${t(`myData.statuses.${r.status}`)}`}
                </Body>
                <Body muted>{new Date(r.created_at).toLocaleDateString(i18n.language)}</Body>
                {r.answer ? <Body>{t('myData.answer', { answer: r.answer })}</Body> : null}
              </View>
            ))}
          </View>
        )}
      </StateView>
    </Screen>
  );
}
