import type { Account } from '../api/client';
import { useServices } from '../services';
import { useResource } from '@aurelius/ui/src/state';

/** The customer's payment account (one per person for now, spec ch. 5). */
export function useAccount() {
  const { api } = useServices();
  return useResource<Account | undefined>(
    async () => (await api.accounts()).accounts[0],
    [api],
    (a) => !a,
  );
}
