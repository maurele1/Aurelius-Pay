import type { Resource } from '@aurelius/ui/src/state';

/** True when the server answered that the AP card is switched off (flag quick_pay_enabled). */
export function cardClosed(resource: Resource<unknown>): boolean {
  return resource.error?.details.reason === 'FEATURE_DISABLED';
}
