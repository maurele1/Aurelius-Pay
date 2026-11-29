import { useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import type { DistributionProposal, Group } from '../../../src/api/client';
import { useServices } from '../../../src/services';
import { Body, Button, Field, Heading, Notice, Screen } from '@aurelius/ui/src/components';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';
import { colors, radius, space } from '@aurelius/ui/src/theme';

/**
 * Changing who receives a round (spec ch. 10): a responsible proposes to swap two rounds nobody
 * has paid into yet; it applies only once both members concerned and a second responsible (or
 * every member, with one responsible) approved. One refusal ends the proposal.
 */
export default function Proposals() {
  const { t } = useTranslation();
  const { api } = useServices();
  const { id } = useLocalSearchParams<{ id: string }>();
  const data = useResource(async () => {
    const [group, list] = await Promise.all([api.group(id), api.distributionProposals(id)]);
    return { group, proposals: list.proposals };
  }, [api, id]);
  return (
    <Screen title={t('groups.proposals')}>
      <Body muted>{t('groups.proposalsBody')}</Body>
      <StateView resource={data}>
        {(d) => <Content group={d.group} proposals={d.proposals} reload={data.reload} />}
      </StateView>
    </Screen>
  );
}

function Content({
  group,
  proposals,
  reload,
}: {
  group: Group;
  proposals: DistributionProposal[];
  reload: () => void;
}) {
  const { t } = useTranslation();
  const { api } = useServices();
  const errorText = useErrorText();
  const [roundA, setRoundA] = useState('');
  const [roundB, setRoundB] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const a = Number.parseInt(roundA, 10);
  const b = Number.parseInt(roundB, 10);
  const canPropose =
    Number.isInteger(a) &&
    Number.isInteger(b) &&
    a > 0 &&
    b > 0 &&
    a !== b &&
    reason.trim().length >= 3;

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      reload();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {proposals.length === 0 ? <Body muted>{t('groups.noProposals')}</Body> : null}
      {proposals.map((p) => (
        <View
          key={p.distribution_proposal_id}
          style={{
            backgroundColor: colors.surface,
            borderRadius: radius,
            padding: space.md,
            gap: 4,
          }}
          testID={`proposal-${p.distribution_proposal_id}`}
        >
          <Heading>{t('groups.swapTitle', { a: p.round_a, b: p.round_b })}</Heading>
          <Body>{p.reason}</Body>
          <Body muted>{t(`groups.proposalStatus.${p.status}`)}</Body>
          {p.approvals.map((x, i) => (
            <Body key={`${p.distribution_proposal_id}-${i}`} muted>
              {`${x.is_me ? t('groups.me', { name: x.display_name }) : x.display_name} : ${t(
                `groups.decision.${x.decision ?? 'WAITING'}`,
              )}`}
            </Body>
          ))}
          {p.can_answer ? (
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <Button
                label={t('groups.approve')}
                disabled={busy}
                onPress={() =>
                  void act(() => api.answerDistribution(p.distribution_proposal_id, 'APPROVE'))
                }
                testID={`approve-${p.distribution_proposal_id}`}
              />
              <Button
                label={t('groups.reject')}
                variant="danger"
                disabled={busy}
                onPress={() =>
                  void act(() => api.answerDistribution(p.distribution_proposal_id, 'REJECT'))
                }
                testID={`reject-${p.distribution_proposal_id}`}
              />
            </View>
          ) : null}
        </View>
      ))}
      {group.my_membership.is_responsible && group.status === 'ACTIVE' ? (
        <>
          <Heading>{t('groups.proposeSwap')}</Heading>
          <Field
            label={t('groups.roundA')}
            value={roundA}
            onChangeText={setRoundA}
            keyboardType="number-pad"
            testID="swap-a"
          />
          <Field
            label={t('groups.roundB')}
            value={roundB}
            onChangeText={setRoundB}
            keyboardType="number-pad"
            testID="swap-b"
          />
          <Field
            label={t('groups.reason')}
            value={reason}
            onChangeText={setReason}
            testID="swap-reason"
          />
          <Button
            label={t('groups.proposeSwapAction')}
            disabled={busy || !canPropose}
            onPress={() =>
              void act(async () => {
                await api.proposeDistribution(group.group_id, a, b, reason.trim());
                setRoundA('');
                setRoundB('');
                setReason('');
              })
            }
            testID="swap-submit"
          />
        </>
      ) : null}
    </>
  );
}
