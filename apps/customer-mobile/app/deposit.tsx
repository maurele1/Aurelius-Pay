import { formatAccountNumber } from '@aurelius/ui/src/account-number';
import { Body, Heading, Screen } from '@aurelius/ui/src/components';
import { StateView } from '@aurelius/ui/src/state';
import { useTranslation } from 'react-i18next';
import { useAccount } from '../src/state/account';
import { AgentPoints } from '../src/ui/agent-points';

/**
 * Cash deposit (spec ch. 11): at an agent point, the customer gives the account number and the
 * cash. The agent confirms with its own PIN: the customer never gives its PIN to an agent.
 */
export default function Deposit() {
  const { t } = useTranslation();
  const account = useAccount();
  return (
    <Screen title={t('deposit.title')}>
      <Body>{t('deposit.body')}</Body>
      <Heading>{t('deposit.number')}</Heading>
      <StateView resource={account} emptyText={t('identity.pending')}>
        {(a) => (
          <Heading testID="deposit-number">
            {a!.account_number ? formatAccountNumber(a!.account_number) : '—'}
          </Heading>
        )}
      </StateView>
      <Body muted>{t('deposit.neverPin')}</Body>
      <Heading>{t('agents.title')}</Heading>
      <AgentPoints service="CASH_DEPOSIT" />
    </Screen>
  );
}
