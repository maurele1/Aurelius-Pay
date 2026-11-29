import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Body, Button, Screen } from '@aurelius/ui/src/components';

/** Pay (Phase 5), Deposit and Withdraw (Phase 6) are not built yet. */
export default function ComingSoon() {
  const { t } = useTranslation();
  const router = useRouter();
  return (
    <Screen title={t('common.comingSoon')}>
      <Body>{t('common.comingSoonBody')}</Body>
      <Button label={t('common.back')} onPress={() => router.back()} variant="secondary" />
    </Screen>
  );
}
