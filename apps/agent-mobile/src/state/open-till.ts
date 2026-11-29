import { useResource } from '@aurelius/ui/src/state';
import { useServices } from '../services';

/** The operator's open till, found again from the server (one at most), or null. */
export function useOpenTill() {
  const { api } = useServices();
  return useResource(async () => (await api.myTills('OPEN')).tills[0] ?? null, [api]);
}
