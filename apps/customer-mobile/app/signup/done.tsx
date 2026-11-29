import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { formatAccountNumber } from '@aurelius/ui/src/account-number';
import { formatMinor } from '@aurelius/ui/src/money';
import { useServices } from '../../src/services';
import { Body, Button, Heading, Notice, Row, Screen } from '@aurelius/ui/src/components';
import { StateView, useResource } from '@aurelius/ui/src/state';

/** Activation (spec ch. 5 step 7): the account number and its limits. */
export default function Done() {
  const { t, i18n } = useTranslation();
  const { api, settings } = useServices();
  const router = useRouter();
  const data = useResource(
    async () => {
      const account = (await api.accounts()).accounts[0];
      if (!account) return undefined;
      const limits = account.status === 'ACTIVE' ? await api.limits(account.id) : null;
      return { account, limits };
    },
    [api],
    (d) => !d,
  );

  return (
    <Screen title={t('activation.title')}>
      <StateView resource={data}>
        {(d) => (
          <>
            <Heading>{t('activation.number')}</Heading>
            <Body>
              {d!.account.account_number ? formatAccountNumber(d!.account.account_number) : '—'}
            </Body>
            {d!.limits ? (
              <>
                <Heading>{t('activation.limitsTitle')}</Heading>
                <Row
                  label={t('activation.perOperation')}
                  value={formatMinor(
                    d!.limits.per_operation_max_minor,
                    d!.limits.currency,
                    i18n.language,
                  )}
                />
                <Row
                  label={t('activation.daily')}
                  value={formatMinor(d!.limits.daily.max_minor, d!.limits.currency, i18n.language)}
                />
                <Row
                  label={t('activation.monthly')}
                  value={formatMinor(
                    d!.limits.monthly.max_minor,
                    d!.limits.currency,
                    i18n.language,
                  )}
                />
                <Notice>{t('account.limitsPlaceholder')}</Notice>
              </>
            ) : (
              <Notice>{t('identity.pending')}</Notice>
            )}
            <Button
              label={t('activation.go')}
              onPress={() => {
                void settings.set('registration-id', '');
                router.replace('/home');
              }}
            />
          </>
        )}
      </StateView>
    </Screen>
  );
}
