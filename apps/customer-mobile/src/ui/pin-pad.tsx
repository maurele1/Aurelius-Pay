import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, radius, space } from './theme';

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'del'] as const;

/**
 * PIN entry (CLAUDE.md security rules): a dedicated keypad, no text field, so no keyboard cache,
 * autofill or clipboard. Digits live only in a local ref; once 6 are typed they are handed to
 * `onComplete` and the ref is emptied at once. The PIN never goes into React state, navigation
 * params, storage or logs; the screen only knows how many digits were typed.
 */
export function PinPad({
  onComplete,
  disabled,
}: {
  onComplete: (pin: string) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const digits = useRef<string[]>([]);
  const [count, setCount] = useState(0);

  const press = (key: (typeof KEYS)[number]) => {
    if (disabled || key === '') return;
    if (key === 'del') {
      digits.current.pop();
    } else if (digits.current.length < 6) {
      digits.current.push(key);
    }
    if (digits.current.length === 6) {
      const pin = digits.current.join('');
      digits.current.length = 0;
      setCount(0);
      onComplete(pin);
      return;
    }
    setCount(digits.current.length);
  };

  return (
    <View style={styles.wrap}>
      <View style={styles.dots} accessibilityLabel={t('pin.entered', { count })} testID="pin-dots">
        {Array.from({ length: 6 }, (_, i) => (
          <View key={i} style={[styles.dot, i < count ? styles.dotFull : null]} />
        ))}
      </View>
      <View style={styles.grid}>
        {KEYS.map((key, i) =>
          key === '' ? (
            <View key={i} style={styles.key} />
          ) : (
            <Pressable
              key={i}
              style={styles.key}
              onPress={() => press(key)}
              accessibilityRole="button"
              accessibilityLabel={key === 'del' ? t('pin.delete') : t('pin.digit', { digit: key })}
              testID={`pin-key-${key}`}
              disabled={disabled}
            >
              <Text style={styles.keyText}>{key === 'del' ? '⌫' : key}</Text>
            </Pressable>
          ),
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: space.lg, alignItems: 'center' },
  dots: { flexDirection: 'row', gap: space.md },
  dot: { width: 14, height: 14, borderRadius: 7, borderWidth: 2, borderColor: colors.text },
  dotFull: { backgroundColor: colors.text },
  grid: { flexDirection: 'row', flexWrap: 'wrap', width: 3 * 88, gap: 0 },
  key: {
    width: 88,
    height: 64,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius,
  },
  keyText: { fontSize: 26, color: colors.text },
});
