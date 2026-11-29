'use client';

import type { ReactNode } from 'react';
import { isAppError } from '../api/errors';
import { useI18n } from '../i18n';
import { Notice, useErrorText } from './components';
import type { Resource } from './use-resource';

/**
 * The five states of every view (spec ch. 3): loading, empty, error, access denied, offline.
 * Not a member and a missing organization look the same (404), on purpose.
 */
export function StateView<T>({
  res,
  isEmpty,
  emptyText,
  onRetry,
  children,
}: {
  res: Resource<T>;
  isEmpty?: (data: T) => boolean;
  emptyText?: string;
  onRetry: () => void;
  children: (data: T) => ReactNode;
}) {
  const { t } = useI18n();
  const errorText = useErrorText();
  if (res.state === 'loading') return <p data-testid="state-loading">{t('common.loading')}</p>;
  if (res.state === 'error') {
    const code = isAppError(res.error) ? res.error.code : 'DEFAULT';
    const kind =
      code === 'OFFLINE'
        ? 'offline'
        : code === 'PERMISSION_DENIED' || code === 'NOT_FOUND'
          ? 'denied'
          : 'error';
    return (
      <div data-testid={`state-${kind}`}>
        <Notice tone="error">{errorText(res.error)}</Notice>
        {kind === 'denied' ? null : (
          <button type="button" onClick={onRetry}>
            {t('common.retry')}
          </button>
        )}
      </div>
    );
  }
  if (isEmpty?.(res.data)) return <p data-testid="state-empty">{emptyText}</p>;
  return <>{children(res.data)}</>;
}
