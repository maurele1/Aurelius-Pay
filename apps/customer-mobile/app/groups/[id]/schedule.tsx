import { useLocalSearchParams, useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import type { GroupRound } from '../../../src/api/client';
import { newIdempotencyKey } from '@aurelius/ui/src/api/idempotency';
import { formatMinor } from '@aurelius/ui/src/money';
import { useServices } from '../../../src/services';
import { useSendFlow } from '../../../src/state/send-flow';
import { Body, Button, Heading, Notice, Row, Screen } from '@aurelius/ui/src/components';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';
import { colors, radius, space } from '@aurelius/ui/src/theme';

/**
 * The calendar (spec ch. 10): each round's dates, beneficiary, what was collected and who paid.
 * My own contribution is paid like any payment: the server's quote (fees and taxes), then the
 * review, the PIN and the passkey. The quote is tied to this contribution, so it is counted once.
 */
export default function Schedule() {
  const { t } = useTranslation();
  const { api } = useServices();
  const { id } = useLocalSearchParams<{ id: string }>();
  const schedules = useResource(
    () => api.groupSchedules(id),
    [api, id],
    (s) => s.rounds.length === 0,
  );
  return (
    <Screen title={t('groups.calendar')}>
      <StateView resource={schedules} emptyText={t('groups.noRounds')}>
        {(s) => <Rounds rounds={s.rounds} currency={s.currency} />}
      </StateView>
    </Screen>
  );
}

function Rounds({ rounds, currency }: { rounds: GroupRound[]; currency: string }) {
  const { t, i18n } = useTranslation();
  const { api, random } = useServices();
  const router = useRouter();
  const flow = useSendFlow();
  const errorText = useErrorText();
  // One key per contribution until its quote succeeds: a retry replays the same request.
  const keys = useRef(new Map<string, string>());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const money = (m: string) => formatMinor(m, currency, i18n.language);

  const pay = async (contributionId: string) => {
    setBusy(true);
    setError(null);
    const key = keys.current.get(contributionId) ?? newIdempotencyKey(random);
    keys.current.set(contributionId, key);
    try {
      const quote = await api.contributionQuote(contributionId, key);
      keys.current.delete(contributionId);
      flow.reset({
        quote,
        contribution: quote.contribution,
        keys: { order: newIdempotencyKey(random) },
      });
      router.push('/send/review');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {rounds.map((r) => {
        const mine = r.contributions.find((c) => c.member.is_me);
        return (
          <View
            key={r.schedule_id}
            style={{
              backgroundColor: colors.surface,
              borderRadius: radius,
              padding: space.md,
              gap: 4,
            }}
            testID={`round-${r.round_no}`}
          >
            <Heading>
              {t('groups.roundTitle', { round: r.round_no, name: r.beneficiary.display_name })}
            </Heading>
            {r.beneficiary.is_me ? <Body>{t('groups.myRound')}</Body> : null}
            <Row label={t('groups.dueOn')} value={r.due_on} />
            <Row label={t('groups.amount')} value={money(r.amount_minor)} />
            <Row
              label={t('groups.collected')}
              value={`${money(r.collected_minor)} / ${money(r.expected_minor)}`}
            />
            <Body muted>
              {r.status === 'COMPLETED'
                ? t('groups.roundCompleted')
                : r.open
                  ? t('groups.roundOpen')
                  : t('groups.roundOpensOn', { date: r.opens_on })}
            </Body>
            {r.contributions.map((c, i) => (
              <Row
                key={c.contribution_id ?? `${r.round_no}-${i}`}
                label={
                  c.member.is_me
                    ? t('groups.me', { name: c.member.display_name })
                    : c.member.display_name
                }
                value={t(`groups.contributionStatus.${c.status}`)}
              />
            ))}
            {mine?.can_pay && mine.contribution_id ? (
              <Button
                label={t('groups.payContribution', { amount: money(mine.amount_minor) })}
                disabled={busy}
                onPress={() => void pay(mine.contribution_id!)}
                testID={`pay-round-${r.round_no}`}
              />
            ) : null}
          </View>
        );
      })}
    </>
  );
}
