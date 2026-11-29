import { useTranslation } from 'react-i18next';
import { formatMinor } from '@aurelius/ui/src/money';
import { useServices } from '../../src/services';
import { useAccount } from '../../src/state/account';
import { Body, Heading, Notice, Row, Screen } from '@aurelius/ui/src/components';
import { StateView, useResource } from '@aurelius/ui/src/state';

/** Limits (spec ch. 5): placeholder values (DEC-07) and what is left today and this month. */
export default function LimitsScreen() {
  const { t } = useTranslation();
  const account = useAccount();
  return (
    <Screen title={t('account.limits')}>
      <StateView resource={account} emptyText={t('identity.pending')}>
        {(a) => <LimitsContent accountId={a!.id} />}
      </StateView>
    </Screen>
  );
}

function LimitsContent({ accountId }: { accountId: string }) {
  const { t, i18n } = useTranslation();
  const { api } = useServices();
  const limits = useResource(() => api.limits(accountId), [api, accountId]);
  return (
    <StateView resource={limits}>
      {(l) => {
        const money = (m: string) => formatMinor(m, l.currency, i18n.language);
        return (
          <>
            {l.placeholder ? <Notice>{t('account.limitsPlaceholder')}</Notice> : null}
            <Row label={t('activation.perOperation')} value={money(l.per_operation_max_minor)} />
            {(['daily', 'monthly'] as const).map((p) => (
              <Body key={p}>
                <Heading>{`${t(`activation.${p}`)} · ${money(l[p].max_minor)}`}</Heading>
                {'\n'}
                {t('account.used', { amount: money(l[p].used_minor) })}
                {' · '}
                {t('account.remaining', { amount: money(l[p].remaining_minor) })}
              </Body>
            ))}
          </>
        );
      }}
    </StateView>
  );
}
