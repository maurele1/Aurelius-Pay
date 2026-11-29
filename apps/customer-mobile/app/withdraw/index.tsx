import { Body, Screen } from '@aurelius/ui/src/components';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { useWithdrawFlow } from '../../src/state/withdraw-flow';
import { AgentPoints } from '../../src/ui/agent-points';

/** Withdrawal, step 1 (spec ch. 11): the agent point where the customer collects the cash. */
export default function WithdrawPoint() {
  const { t } = useTranslation();
  const router = useRouter();
  const flow = useWithdrawFlow();
  return (
    <Screen title={t('withdraw.title')}>
      <Body muted>{t('withdraw.body')}</Body>
      <AgentPoints
        service="CASH_WITHDRAWAL"
        onChoose={(point) => {
          flow.reset({ point });
          router.push('/withdraw/amount');
        }}
      />
    </Screen>
  );
}
