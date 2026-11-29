import {
  type DependencyList,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { AppError, isAppError } from './api/errors';
import { Body, Button, Loading, Notice } from './components';

/** i18n key of an API error code (spec ch. 18); unknown codes fall back to a generic message. */
export function errorKey(i18n: { exists: (key: string) => boolean }, code: string): string {
  return code !== 'reasons' && i18n.exists(`errors.${code}`) ? `errors.${code}` : 'errors.default';
}

/** The five states every screen has (spec ch. 3): loading, empty, error, access denied, offline. */
export type Phase = 'loading' | 'ready' | 'empty' | 'error' | 'denied' | 'offline';

export interface Resource<T> {
  phase: Phase;
  data: T | undefined;
  error: AppError | undefined;
  reload: () => void;
}

export function phaseOfError(e: unknown): Phase {
  if (!isAppError(e)) return 'error';
  if (e.offline) return 'offline';
  if (e.accessDenied) return 'denied';
  return 'error';
}

/** Loads data for a screen and tracks its phase. `isEmpty` decides the empty state. */
export function useResource<T>(
  load: () => Promise<T>,
  deps: DependencyList,
  isEmpty: (data: T) => boolean = () => false,
): Resource<T> {
  const [state, setState] = useState<{ phase: Phase; data?: T; error?: AppError }>({
    phase: 'loading',
  });
  const [tick, setTick] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const emptyRef = useRef(isEmpty);
  emptyRef.current = isEmpty;

  useEffect(() => {
    let alive = true;
    setState((s) => ({ ...s, phase: 'loading' }));
    loadRef.current().then(
      (data) => alive && setState({ phase: emptyRef.current(data) ? 'empty' : 'ready', data }),
      (e: unknown) =>
        alive &&
        setState({
          phase: phaseOfError(e),
          error: isAppError(e) ? e : new AppError('INTERNAL_ERROR', 500),
        }),
    );
    return () => {
      alive = false;
    };
  }, [...deps, tick]);

  const reload = useCallback(() => setTick((n) => n + 1), []);
  return { phase: state.phase, data: state.data, error: state.error, reload };
}

/** Renders the non-ready phases in one consistent way, or the screen's content when ready. */
export function StateView<T>({
  resource,
  children,
  emptyText,
}: {
  resource: Resource<T>;
  children: (data: T) => ReactNode;
  emptyText?: string;
}) {
  const { t, i18n } = useTranslation();
  switch (resource.phase) {
    case 'loading':
      return <Loading />;
    case 'empty':
      return (
        <View testID="state-empty">
          <Body muted>{emptyText ?? t('common.empty')}</Body>
        </View>
      );
    case 'denied':
      return (
        <View testID="state-denied">
          <Notice tone="error">{t('common.accessDenied')}</Notice>
        </View>
      );
    case 'offline':
      return (
        <View testID="state-offline">
          <Notice tone="error">{t('common.offline')}</Notice>
          <Button label={t('common.retry')} onPress={resource.reload} variant="secondary" />
        </View>
      );
    case 'error':
      return (
        <View testID="state-error">
          <Notice tone="error">
            {t(resource.error ? errorKey(i18n, resource.error.code) : 'common.error')}
          </Notice>
          <Button label={t('common.retry')} onPress={resource.reload} variant="secondary" />
        </View>
      );
    case 'ready':
      return <>{children(resource.data as T)}</>;
  }
}

/** Message for an action's error (button press), same wording as the states above. */
export function useErrorText() {
  const { t, i18n } = useTranslation();
  return (e: unknown) => {
    if (!isAppError(e)) return t('common.error');
    // A business reason the server gives (for example an expired link) says more than the code.
    const reason = e.details['reason'];
    if (typeof reason === 'string' && i18n.exists(`errors.reasons.${reason}`)) {
      return t(`errors.reasons.${reason}`);
    }
    if (e.code === 'VALIDATION_FAILED' && typeof e.details['remaining_minor'] === 'string') {
      return t('errors.amountNotDue');
    }
    return t(errorKey(i18n, e.code));
  };
}
