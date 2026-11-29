import { isAppError } from '@aurelius/ui/src/api/errors';
import { Body, Button, Field, Heading, Notice, Row, Screen } from '@aurelius/ui/src/components';
import { formatMinor } from '@aurelius/ui/src/money';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isWithdrawal } from '../../src/api/client';
import { normalizeWithdrawalCode } from '../../src/lib/withdrawal-qr';
import { useServices } from '../../src/services';
import { useOpenTill } from '../../src/state/open-till';

/**
 * Acceptance (ADR-0009): the operator types the code the customer gives, at its own open till.
 * The server checks it (5 attempts; the fifth cancels the withdrawal) and that the till holds the
 * cash. Nothing is handed over yet.
 */
export default function WithdrawalCode() {
  const { t, i18n } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const params = useLocalSearchParams<{ id?: string }>();
  const id = params.id ?? '';
  const till = useOpenTill();
  const op = useResource(async () => {
    const found = await api.operation(id);
    return isWithdrawal(found) ? found : null;
  }, [api, id]);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const normalized = normalizeWithdrawalCode(code);

  const accept = async (tillId: string) => {
    if (!normalized) return;
    setBusy(true);
    setError(null);
    try {
      await api.accept(id, tillId, normalized);
      router.replace({ pathname: '/operation/[id]', params: { id } });
    } catch (e) {
      setCode('');
      const left = isAppError(e) ? e.details['attempts_left'] : undefined;
      if (typeof left === 'number') {
        setError(
          left > 0 ? t('withdrawal.wrongCode', { count: left }) : t('withdrawal.codeExhausted'),
        );
        if (left === 0) op.reload();
      } else {
        setError(errorText(e));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen title={t('withdrawal.codeTitle')}>
      <StateView resource={op}>
        {(w) =>
          w ? (
            <>
              <Heading testID="customer-name">{w.customer?.display_name ?? '—'}</Heading>
              <Body muted>{w.customer?.account_number_masked ?? ''}</Body>
              <Row
                label={t('withdrawal.cashOut')}
                value={formatMinor(w.cash_out_minor, w.currency, i18n.language)}
                strong
              />
              {w.status !== 'FUNDS_RESERVED' ? (
                <Notice tone="error">{t(`withdrawal.status.${w.status}`)}</Notice>
              ) : null}
            </>
          ) : (
            <Notice tone="error">{t('common.accessDenied')}</Notice>
          )
        }
      </StateView>
      <Body muted>{t('withdrawal.codeBody')}</Body>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Field
        label={t('withdrawal.code')}
        value={code}
        onChangeText={setCode}
        keyboardType="number-pad"
        autoComplete="off"
        maxLength={10}
        testID="withdrawal-code"
      />
      <StateView resource={till}>
        {(open) => (
          <Button
            label={t('withdrawal.accept')}
            onPress={() => open && void accept(open.till_id)}
            disabled={busy || !normalized || !open}
            testID="withdrawal-accept"
          />
        )}
      </StateView>
    </Screen>
  );
}
