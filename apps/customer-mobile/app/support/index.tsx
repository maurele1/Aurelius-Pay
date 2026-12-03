import { Body, Button, Screen } from '@aurelius/ui/src/components';
import { StateView, useResource } from '@aurelius/ui/src/state';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { useServices } from '../../src/services';

/** The person's support cases, and a general question. */
export default function SupportCases() {
  const { t } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const res = useResource(() => api.supportCases(), [api]);
  return (
    <Screen title={t('support.listTitle')}>
      <Button
        label={t('support.ask')}
        onPress={() => router.push('/support/new')}
        testID="support-new"
      />
      <StateView resource={res}>
        {({ support_cases }) =>
          support_cases.length === 0 ? (
            <Body muted>{t('support.none')}</Body>
          ) : (
            <>
              {support_cases.map((c) => (
                <Button
                  key={c.support_case_id}
                  label={`${c.reference} · ${t(`support.topics.${c.topic}`)} · ${t(
                    `support.statuses.${c.status}`,
                  )}`}
                  onPress={() => router.push(`/support/${c.support_case_id}`)}
                  variant="secondary"
                />
              ))}
            </>
          )
        }
      </StateView>
    </Screen>
  );
}
