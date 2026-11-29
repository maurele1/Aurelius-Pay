import { useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import type { Group } from '../../../src/api/client';
import { useServices } from '../../../src/services';
import { useAccount } from '../../../src/state/account';
import { RulesCard } from '../../../src/ui/group-rules';
import { Body, Button, Heading, Notice, Row, Screen } from '@aurelius/ui/src/components';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';

/**
 * One tontine (spec ch. 10): members' short names and statuses, the rules in force and the ones
 * waiting for acceptance. Never another member's balance or operations.
 */
export default function GroupScreen() {
  const { t } = useTranslation();
  const { api } = useServices();
  const { id } = useLocalSearchParams<{ id: string }>();
  const group = useResource(() => api.group(id), [api, id]);
  return (
    <Screen title={t('groups.title')}>
      <StateView resource={group}>
        {(g) => <GroupContent group={g} reload={group.reload} />}
      </StateView>
    </Screen>
  );
}

function GroupContent({ group, reload }: { group: Group; reload: () => void }) {
  const { t } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const account = useAccount();
  const errorText = useErrorText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const me = group.my_membership;
  const responsible = me.is_responsible && me.status === 'ACTIVE';
  const pending = group.pending_rules;
  const go = (pathname: string) => router.push({ pathname, params: { id: group.group_id } });

  const act = async (fn: () => Promise<unknown>, after?: () => void) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      if (after) after();
      else reload();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Heading testID="group-name">{group.name}</Heading>
      <Row label={t('groups.statusLabel')} value={t(`groups.status.${group.status}`)} />
      <Row label={t('groups.myRole')} value={t(`groups.role.${me.role}`)} />
      <Notice>{t('groups.directMode')}</Notice>
      {error ? <Notice tone="error">{error}</Notice> : null}

      {me.status === 'INVITED' ? (
        <>
          <Notice>{t('groups.invitedBody')}</Notice>
          <Button
            label={t('groups.join')}
            disabled={busy || !account.data}
            onPress={() => void act(() => api.joinGroup(group.group_id, account.data!.id))}
            testID="group-join"
          />
          <Button
            label={t('groups.decline')}
            variant="secondary"
            disabled={busy}
            onPress={() =>
              void act(
                () => api.declineGroup(group.group_id),
                () => router.replace('/groups'),
              )
            }
            testID="group-decline"
          />
        </>
      ) : null}

      {pending ? (
        <>
          <Heading>{t('groups.pendingRules')}</Heading>
          <RulesCard rules={pending} currency={group.currency} />
          {me.status === 'ACTIVE' && !pending.accepted_by_me ? (
            <>
              <Body muted>{t('groups.acceptBody')}</Body>
              <Button
                label={t('groups.accept')}
                disabled={busy}
                onPress={() =>
                  void act(() =>
                    api.acceptRules(group.group_id, pending.version_no, pending.rules_hash),
                  )
                }
                testID="rules-accept"
              />
            </>
          ) : pending.accepted_by_me ? (
            <Body muted>{t('groups.acceptedByMe')}</Body>
          ) : null}
        </>
      ) : null}

      {group.active_rules ? (
        <>
          <Heading>{t('groups.activeRules')}</Heading>
          <RulesCard rules={group.active_rules} currency={group.currency} />
        </>
      ) : null}

      <Heading>{t('groups.members')}</Heading>
      <View style={{ gap: 4 }}>
        {group.members.map((m) => (
          <Row
            key={m.membership_id}
            label={m.is_me ? t('groups.me', { name: m.display_name }) : m.display_name}
            value={
              m.status === 'INVITED'
                ? t('groups.invited')
                : m.accepted_pending_rules === false
                  ? t('groups.notAcceptedYet')
                  : t(`groups.role.${m.role}`)
            }
          />
        ))}
      </View>

      {me.status === 'ACTIVE' && group.started_at ? (
        <Button
          label={t('groups.calendar')}
          onPress={() => go('/groups/[id]/schedule')}
          testID="group-calendar"
        />
      ) : null}
      {me.status === 'ACTIVE' && group.status === 'ACTIVE' ? (
        <Button
          label={t('groups.proposals')}
          variant="secondary"
          onPress={() => go('/groups/[id]/proposals')}
          testID="group-proposals"
        />
      ) : null}
      {responsible && group.status === 'FORMING' ? (
        <Button
          label={t('groups.invite')}
          variant="secondary"
          onPress={() => go('/groups/[id]/invite')}
          testID="group-invite"
        />
      ) : null}
      {responsible && group.status !== 'COMPLETED' ? (
        <Button
          label={t('groups.proposeRules')}
          variant="secondary"
          onPress={() => go('/groups/[id]/rules')}
          testID="group-propose-rules"
        />
      ) : null}
    </>
  );
}
