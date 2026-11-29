import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  type TextInputProps,
  View,
} from 'react-native';
import { useServices } from '../services';
import { colors, radius, space } from './theme';

/** Visible on every screen while partners, pricing or the passkey are simulated (CLAUDE.md). */
export function SimulationBanner() {
  const { t } = useTranslation();
  const { appEnv } = useServices();
  if (appEnv === 'production') return null;
  return (
    <View style={styles.banner} accessibilityRole="alert" testID="simulation-banner">
      <Text style={styles.bannerText}>{t('common.simulation')}</Text>
    </View>
  );
}

export function Screen({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <View style={styles.screen}>
      <SimulationBanner />
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {title ? (
          <Text style={styles.title} accessibilityRole="header">
            {title}
          </Text>
        ) : null}
        {children}
      </ScrollView>
    </View>
  );
}

export function Body({ children, muted }: { children: ReactNode; muted?: boolean }) {
  return <Text style={[styles.body, muted ? styles.muted : null]}>{children}</Text>;
}

export function Heading({ children, testID }: { children: ReactNode; testID?: string }) {
  return (
    <Text style={styles.heading} accessibilityRole="header" testID={testID}>
      {children}
    </Text>
  );
}

export function Button({
  label,
  onPress,
  disabled,
  variant = 'primary',
  testID,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  variant?: 'primary' | 'secondary' | 'danger';
  testID?: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      testID={testID}
      style={[
        styles.button,
        variant === 'secondary' ? styles.buttonSecondary : null,
        variant === 'danger' ? styles.buttonDanger : null,
        disabled ? styles.disabled : null,
      ]}
    >
      <Text
        style={[styles.buttonText, variant === 'secondary' ? styles.buttonTextSecondary : null]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export function Field({ label, ...props }: TextInputProps & { label: string }) {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <TextInput accessibilityLabel={label} style={styles.input} autoCorrect={false} {...props} />
    </View>
  );
}

export function Row({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <View style={styles.row}>
      <Text style={[styles.body, strong ? styles.strong : null]}>{label}</Text>
      <Text style={[styles.body, strong ? styles.strong : null]}>{value}</Text>
    </View>
  );
}

export function Notice({
  children,
  tone = 'info',
}: {
  children: ReactNode;
  tone?: 'info' | 'error';
}) {
  return (
    <Text
      style={[styles.notice, tone === 'error' ? styles.noticeError : null]}
      accessibilityRole={tone === 'error' ? 'alert' : 'text'}
    >
      {children}
    </Text>
  );
}

export function Loading() {
  const { t } = useTranslation();
  return (
    <View style={styles.center} testID="state-loading">
      <ActivityIndicator accessibilityLabel={t('common.loading')} />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  content: { padding: space.md, gap: space.md },
  banner: {
    backgroundColor: colors.warningSurface,
    paddingVertical: space.xs,
    paddingHorizontal: space.md,
  },
  bannerText: { color: colors.warning, fontWeight: '700', fontSize: 12, textAlign: 'center' },
  title: { fontSize: 24, fontWeight: '700', color: colors.text },
  heading: { fontSize: 18, fontWeight: '600', color: colors.text },
  body: { fontSize: 16, color: colors.text },
  muted: { color: colors.muted },
  strong: { fontWeight: '700' },
  button: {
    backgroundColor: colors.primary,
    borderRadius: radius,
    padding: space.md,
    alignItems: 'center',
  },
  buttonSecondary: { backgroundColor: colors.surface },
  buttonDanger: { backgroundColor: colors.danger },
  buttonText: { color: colors.onPrimary, fontWeight: '600', fontSize: 16 },
  buttonTextSecondary: { color: colors.text },
  disabled: { opacity: 0.5 },
  field: { gap: space.xs },
  label: { color: colors.muted, fontSize: 14 },
  input: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius,
    padding: space.md,
    fontSize: 16,
    color: colors.text,
  },
  row: { flexDirection: 'row', justifyContent: 'space-between', gap: space.md },
  notice: {
    backgroundColor: colors.surface,
    padding: space.md,
    borderRadius: radius,
    color: colors.text,
  },
  noticeError: { color: colors.danger },
  center: { padding: space.xl, alignItems: 'center' },
});
