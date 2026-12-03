import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { formatAccountNumber } from '@aurelius/ui/src/account-number';
import { useServices } from '../../src/services';
import { useAccount } from '../../src/state/account';
import { Body, Button, Heading, Screen } from '@aurelius/ui/src/components';
import { StateView } from '@aurelius/ui/src/state';

/** Account (spec ch. 3): number, devices, security, limits, sign out. */
export default function AccountScreen() {
  const { t } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const account = useAccount();
  return (
    <Screen title={t('account.title')}>
      <StateView resource={account} emptyText={t('identity.pending')}>
        {(a) => (
          <>
            <Heading>{t('account.number')}</Heading>
            <Body>{a!.account_number ? formatAccountNumber(a!.account_number) : '—'}</Body>
          </>
        )}
      </StateView>
      <Button
        label={t('account.devices')}
        onPress={() => router.push('/account/devices')}
        variant="secondary"
      />
      <Button
        label={t('account.changePin')}
        onPress={() => router.push('/account/change-pin')}
        variant="secondary"
      />
      <Button
        label={t('account.businessLink')}
        onPress={() => router.push('/account/business-link')}
        variant="secondary"
      />
      <Button
        label={t('account.agentLink')}
        onPress={() =>
          router.push({ pathname: '/account/business-link', params: { audience: 'AGENT' } })
        }
        variant="secondary"
        testID="agent-link"
      />
      <Button
        label={t('account.limits')}
        onPress={() => router.push('/account/limits')}
        variant="secondary"
      />
      <Button
        label={t('account.support')}
        onPress={() => router.push('/support')}
        variant="secondary"
        testID="account-support"
      />
      <Button
        label={t('account.compromised')}
        onPress={() => router.push('/account/compromised')}
        variant="secondary"
        testID="account-compromised"
      />
      <Button
        label={t('account.myData')}
        onPress={() => router.push('/account/my-data')}
        variant="secondary"
        testID="my-data"
      />
      <Button
        label={t('account.closeAccount')}
        onPress={() => router.push('/account/close')}
        variant="secondary"
        testID="close-account"
      />
      <Button
        label={t('account.logout')}
        variant="danger"
        onPress={() => {
          // The session is cleared on the phone even if the server cannot be reached.
          void api
            .logout()
            .catch(() => undefined)
            .finally(() => router.replace('/welcome'));
        }}
        testID="logout"
      />
    </Screen>
  );
}
