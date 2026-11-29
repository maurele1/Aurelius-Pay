'use client';

import { useCallback, useEffect, useState } from 'react';

export type Resource<T> =
  { state: 'loading' } | { state: 'ready'; data: T } | { state: 'error'; error: unknown };

/** Loads once and on reload(); keeps the last error to show the right state. */
export function useResource<T>(load: () => Promise<T>, deps: unknown[]) {
  const [res, setRes] = useState<Resource<T>>({ state: 'loading' });
  const run = useCallback(() => {
    setRes({ state: 'loading' });
    load().then(
      (data) => setRes({ state: 'ready', data }),
      (error: unknown) => setRes({ state: 'error', error }),
    );
  }, deps);
  useEffect(run, [run]);
  return { res, reload: run };
}
