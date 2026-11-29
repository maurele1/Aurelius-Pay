import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import type { ActivityFilter, ActivityItem, ActivityState } from '../../src/api/client';
import { useServices } from '../../src/services';
import { useAccount } from '../../src/state/account';
import { ActivityRow } from '../../src/ui/activity-row';
import { Button, Screen } from '@aurelius/ui/src/components';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';

const STATES: ActivityState[] = ['COMPLETED', 'PENDING', 'FAILED', 'CANCELLED'];

/** History (spec ch. 3): filterable list of payments sent and received; sent ones open a receipt. */
export default function History() {
  const { t } = useTranslation();
  const account = useAccount();
  return (
    <Screen title={t('history.title')}>
      <StateView resource={account} emptyText={t('identity.pending')}>
        {(a) => <HistoryList accountId={a!.id} />}
      </StateView>
    </Screen>
  );
}

function HistoryList({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  const { api } = useServices();
  const errorText = useErrorText();
  const [direction, setDirection] = useState<'IN' | 'OUT' | undefined>(undefined);
  const [state, setState] = useState<ActivityState | undefined>(undefined);
  const [more, setMore] = useState<{ items: ActivityItem[]; cursor: string | null }>({
    items: [],
    cursor: null,
  });
  const [moreError, setMoreError] = useState<string | null>(null);
  const filter: ActivityFilter = {
    limit: 20,
    ...(direction ? { direction } : {}),
    ...(state ? { state } : {}),
  };
  const page = useResource(
    async () => {
      const res = await api.activity(accountId, filter);
      setMore({ items: [], cursor: res.next_cursor });
      return res.items;
    },
    [api, accountId, direction, state],
    (items) => items.length === 0,
  );

  const loadMore = async () => {
    if (!more.cursor) return;
    try {
      const res = await api.activity(accountId, { ...filter, cursor: more.cursor });
      setMore((m) => ({ items: [...m.items, ...res.items], cursor: res.next_cursor }));
    } catch (e) {
      setMoreError(errorText(e));
    }
  };

  return (
    <>
      <View style={{ flexDirection: 'row', gap: 8 }}>
        {([undefined, 'IN', 'OUT'] as const).map((d) => (
          <Button
            key={d ?? 'all'}
            label={t(d === 'IN' ? 'history.in' : d === 'OUT' ? 'history.out' : 'history.all')}
            onPress={() => setDirection(d)}
            variant={direction === d ? 'primary' : 'secondary'}
            testID={`filter-${d ?? 'all'}`}
          />
        ))}
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        <Button
          label={t('history.allStates')}
          onPress={() => setState(undefined)}
          variant={state ? 'secondary' : 'primary'}
        />
        {STATES.map((s) => (
          <Button
            key={s}
            label={t(`status.${s}`)}
            onPress={() => setState(s)}
            variant={state === s ? 'primary' : 'secondary'}
            testID={`state-${s}`}
          />
        ))}
      </View>
      <StateView resource={page}>
        {(items) => (
          <View style={{ gap: 8 }}>
            {[...items, ...more.items].map((i) => (
              <ActivityRow key={i.activity_id} item={i} />
            ))}
            {moreError ? (
              <Button label={moreError} onPress={() => void loadMore()} variant="secondary" />
            ) : null}
            {more.cursor ? (
              <Button
                label={t('history.more')}
                onPress={() => void loadMore()}
                variant="secondary"
                testID="more"
              />
            ) : null}
          </View>
        )}
      </StateView>
    </>
  );
}
