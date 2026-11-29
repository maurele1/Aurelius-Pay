import { useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import type { Group } from '../../../src/api/client';
import { useServices } from '../../../src/services';
import { formatMinor, parseAmountInput } from '@aurelius/ui/src/money';
import { Body, Button, Field, Heading, Notice, Row, Screen } from '@aurelius/ui/src/components';
import { StateView, useErrorText, useResource } from '@aurelius/ui/src/state';

/**
 * A responsible proposes the next rule version (spec ch. 10). Every active member must accept it.
 * Once the cycle has started, only the amount and the exit terms can change (for the rounds not
 * open yet); the order, the frequency and the start date stay as accepted.
 */
export default function ProposeRules() {
  const { t } = useTranslation();
  const { api } = useServices();
  const { id } = useLocalSearchParams<{ id: string }>();
  const group = useResource(() => api.group(id), [api, id]);
  return (
    <Screen title={t('groups.proposeRules')}>
      <StateView resource={group}>{(g) => <RulesForm group={g} />}</StateView>
    </Screen>
  );
}

function todayIso() {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function RulesForm({ group }: { group: Group }) {
  const { t, i18n } = useTranslation();
  const { api } = useServices();
  const router = useRouter();
  const errorText = useErrorText();
  const base = group.pending_rules ?? group.active_rules;
  const started = group.started_at !== null;
  const active = group.members.filter((m) => m.status === 'ACTIVE');
  const names = new Map(active.map((m) => [m.membership_id, m.display_name]));
  const initialOrder = base
    ? base.payout_order.map((p) => p.membership_id).filter((m) => names.has(m))
    : [];
  for (const m of active)
    if (!initialOrder.includes(m.membership_id)) initialOrder.push(m.membership_id);

  const [amount, setAmount] = useState(base?.contribution_minor ?? '');
  const [frequency, setFrequency] = useState<'WEEKLY' | 'MONTHLY'>(base?.frequency ?? 'MONTHLY');
  const [startDate, setStartDate] = useState(base?.start_date ?? todayIso());
  const [exitTerms, setExitTerms] = useState(base?.exit_terms ?? '');
  const [order, setOrder] = useState(initialOrder);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const minor = parseAmountInput(amount, group.currency);
  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(startDate);

  const move = (i: number, by: -1 | 1) =>
    setOrder((o) => {
      const next = [...o];
      const j = i + by;
      if (j < 0 || j >= next.length) return o;
      [next[i], next[j]] = [next[j]!, next[i]!];
      return next;
    });

  const submit = async () => {
    if (!minor) return;
    setBusy(true);
    setError(null);
    try {
      await api.proposeRules(group.group_id, {
        contribution_minor: minor,
        frequency,
        start_date: startDate,
        exit_terms: exitTerms.trim(),
        payout_order: order,
      });
      router.replace({ pathname: '/groups/[id]', params: { id: group.group_id } });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Body muted>{started ? t('groups.rulesDuringCycle') : t('groups.rulesBody')}</Body>
      <Field
        label={t('groups.contribution')}
        value={amount}
        onChangeText={setAmount}
        keyboardType="number-pad"
        testID="rules-amount"
      />
      {minor ? <Body muted>{formatMinor(minor, group.currency, i18n.language)}</Body> : null}
      {started ? (
        <>
          <Row label={t('groups.frequency')} value={t(`groups.${frequency}`)} />
          <Row label={t('groups.startDate')} value={startDate} />
        </>
      ) : (
        <>
          <Button
            label={`${t('groups.frequency')} : ${t(`groups.${frequency}`)}`}
            variant="secondary"
            onPress={() => setFrequency((f) => (f === 'WEEKLY' ? 'MONTHLY' : 'WEEKLY'))}
            testID="rules-frequency"
          />
          <Field
            label={t('groups.startDateInput')}
            value={startDate}
            onChangeText={setStartDate}
            testID="rules-start"
          />
        </>
      )}
      <Field
        label={t('groups.exitTerms')}
        value={exitTerms}
        onChangeText={setExitTerms}
        multiline
        testID="rules-exit"
      />
      <Heading>{t('groups.payoutOrder')}</Heading>
      <View style={{ gap: 4 }}>
        {order.map((m, i) => (
          <View key={m} style={{ gap: 4 }}>
            <Body>{t('groups.roundOf', { round: i + 1, name: names.get(m) ?? '—' })}</Body>
            {started ? null : (
              <View style={{ flexDirection: 'row', gap: 8 }}>
                <Button
                  label={t('groups.moveUp')}
                  variant="secondary"
                  disabled={i === 0}
                  onPress={() => move(i, -1)}
                  testID={`order-up-${i}`}
                />
                <Button
                  label={t('groups.moveDown')}
                  variant="secondary"
                  disabled={i === order.length - 1}
                  onPress={() => move(i, 1)}
                  testID={`order-down-${i}`}
                />
              </View>
            )}
          </View>
        ))}
      </View>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Button
        label={t('groups.proposeAction')}
        onPress={() => void submit()}
        disabled={busy || !minor || !validDate || exitTerms.trim().length < 10}
        testID="rules-submit"
      />
    </>
  );
}
