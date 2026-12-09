import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, Text, View } from 'react-native';
import type { Account } from '../src/api/client';
import { formatMinor } from '@aurelius/ui/src/money';
import { useServices } from '../src/services';
import { useAccount } from '../src/state/account';
import { useSendFlow } from '../src/state/send-flow';
import { ActivityRow } from '../src/ui/activity-row';
import { Body, Button, Heading, Screen } from '@aurelius/ui/src/components';
import { StateView, useResource } from '@aurelius/ui/src/state';
import { colors, space } from '@aurelius/ui/src/theme';

/** Home (spec ch. 3): available balance, held amounts, hide balance, 5 actions, favorites, recent. */
export default function Home() {
  const { t } = useTranslation();
  const account = useAccount();
  return (
    <Screen>
      <StateView resource={account} emptyText={t('identity.pending')}>
        {(a) => <HomeContent account={a!} />}
      </StateView>
    </Screen>
  );
}

function HomeContent({ account }: { account: Account }) {
  const { t, i18n } = useTranslation();
  const { api, settings } = useServices();
  const router = useRouter();
  const flow = useSendFlow();
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    void settings.get('hide-balance').then((v) => setHidden(v === '1'));
  }, [settings]);
  const toggle = () => {
    setHidden((h) => {
      void settings.set('hide-balance', h ? '0' : '1');
      return !h;
    });
  };

  const balance = useResource(() => api.balance(account.id), [api, account.id]);
  const favorites = useResource(
    async () => (await api.favorites()).favorites.slice(0, 5),
    [api],
    (f) => f.length === 0,
  );
  const recent = useResource(
    async () => (await api.activity(account.id, { limit: 5 })).items,
    [api, account.id],
    (i) => i.length === 0,
  );
  const money = (m: string) => formatMinor(m, account.currency, i18n.language);

  const actions: Array<{ key: string; label: string; go: () => void }> = [
    // The AP card (ADR-0018): quick access to Pay and Receive on the same account.
    { key: 'card', label: t('card.open'), go: () => router.push('/card') },
    {
      key: 'send',
      label: t('home.send'),
      go: () => {
        flow.reset();
        router.push('/send');
      },
    },
    {
      key: 'pay',
      label: t('home.pay'),
      go: () => {
        flow.reset();
        router.push('/pay');
      },
    },
    { key: 'receive', label: t('home.receive'), go: () => router.push('/receive') },
    { key: 'topup', label: t('home.topup'), go: () => router.push('/topup') },
    { key: 'diaspora', label: t('home.diaspora'), go: () => router.push('/diaspora') },
    { key: 'deposit', label: t('home.deposit'), go: () => router.push('/deposit') },
    { key: 'withdraw', label: t('home.withdraw'), go: () => router.push('/withdraw') },
  ];

  return (
    <>
      <View style={{ gap: space.xs }}>
        <Body muted>{t('home.available')}</Body>
        <StateView resource={balance}>
          {(b) => (
            <>
              <Text
                style={{ fontSize: 32, fontWeight: '700', color: colors.text }}
                testID="available"
              >
                {hidden ? t('home.hidden') : money(b.available_minor)}
              </Text>
              {!hidden && b.held_minor !== '0' ? (
                <Body muted>{t('home.held', { amount: money(b.held_minor) })}</Body>
              ) : null}
            </>
          )}
        </StateView>
        <Pressable onPress={toggle} accessibilityRole="button" testID="toggle-balance">
          <Text style={{ color: colors.primary }}>{hidden ? t('home.show') : t('home.hide')}</Text>
        </Pressable>
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.sm }}>
        {actions.map((a) => (
          <Button
            key={a.key}
            label={a.label}
            onPress={a.go}
            variant="secondary"
            testID={`action-${a.key}`}
          />
        ))}
      </View>
      <Heading>{t('home.favorites')}</Heading>
      <StateView resource={favorites}>
        {(list) => (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.sm }}>
            {list.map((f) => (
              <Button
                key={f.favorite_id}
                label={f.nickname ?? f.display_name}
                variant="secondary"
                disabled={!f.available}
                onPress={() => {
                  flow.reset({ accountNumber: f.account_number });
                  router.push('/send');
                }}
              />
            ))}
          </View>
        )}
      </StateView>
      <Heading>{t('home.recent')}</Heading>
      <StateView resource={recent}>
        {(items) => (
          <View style={{ gap: space.sm }}>
            {items.map((i) => (
              <ActivityRow key={i.activity_id} item={i} />
            ))}
          </View>
        )}
      </StateView>
      <Button
        label={t('home.seeAll')}
        onPress={() => router.push('/history')}
        variant="secondary"
      />
      <Button
        label={t('home.account')}
        onPress={() => router.push('/account')}
        variant="secondary"
      />
    </>
  );
}
