'use client';

import { useServices } from '../services';
import { useResource } from './use-resource';

/**
 * The currency of an organization: the currency of its country (ADR-0026), known to every member,
 * cashiers included (they do not see the account). Never assumed.
 */
export function useOrgCurrency(orgId: string) {
  const { api } = useServices();
  const { res } = useResource(async () => {
    const [org, list] = await Promise.all([api.organization(orgId), api.countries()]);
    const currency = list.countries.find((c) => c.code === org.country)?.currency;
    if (!currency) throw new Error('Unknown country');
    return currency;
  }, [api, orgId]);
  return res.state === 'ready' ? res.data : null;
}
