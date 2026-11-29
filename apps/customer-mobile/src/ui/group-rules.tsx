import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import type { GroupRules } from '../api/client';
import { formatMinor } from '@aurelius/ui/src/money';
import { Body, Row } from '@aurelius/ui/src/components';
import { colors, radius, space } from '@aurelius/ui/src/theme';

/** One rule version as members read it before accepting (spec ch. 10): every term, in order. */
export function RulesCard({ rules, currency }: { rules: GroupRules; currency: string }) {
  const { t, i18n } = useTranslation();
  return (
    <View
      style={{ backgroundColor: colors.surface, borderRadius: radius, padding: space.md, gap: 4 }}
      testID={`rules-${rules.version_no}`}
    >
      <Row label={t('groups.version')} value={String(rules.version_no)} />
      <Row
        label={t('groups.contribution')}
        value={formatMinor(rules.contribution_minor, currency, i18n.language)}
        strong
      />
      <Row label={t('groups.frequency')} value={t(`groups.${rules.frequency}`)} />
      <Row label={t('groups.startDate')} value={rules.start_date} />
      <Body muted>{t('groups.payoutOrder')}</Body>
      {rules.payout_order.map((m, i) => (
        <Body key={m.membership_id}>
          {t('groups.roundOf', { round: i + 1, name: m.display_name ?? '—' })}
        </Body>
      ))}
      <Body muted>{t('groups.exitTerms')}</Body>
      <Body>{rules.exit_terms}</Body>
      {rules.member_count !== undefined ? (
        <Body muted>
          {t('groups.acceptedCount', {
            count: rules.accepted_count ?? 0,
            total: rules.member_count,
          })}
        </Body>
      ) : null}
    </View>
  );
}
