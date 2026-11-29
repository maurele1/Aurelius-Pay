import { useRouter } from 'expo-router';
import type { InvoiceLookup, Lookup } from '../api/client';
import type { PayTarget } from '../lib/qr';
import { useServices } from '../services';
import { useSendFlow } from './send-flow';

/** An invoice lookup seen as a beneficiary lookup: the quote only needs the lookup id. */
export function asLookup(found: InvoiceLookup): Lookup {
  return {
    beneficiary_lookup_id: found.beneficiary_lookup_id,
    display_name: found.display_name,
    account_number_masked: found.account_number_masked ?? '',
    currency: found.currency,
    expires_at: found.expires_at,
  };
}

/**
 * Opens what a QR or a link names. Nothing here debits: an account goes to the send screen, a
 * merchant location to the amount, a payment request to its details; the quote and the PIN follow.
 */
export function useOpenPayTarget() {
  const { api } = useServices();
  const router = useRouter();
  const flow = useSendFlow();
  return async (target: PayTarget) => {
    if (target.kind === 'account') {
      flow.reset({ accountNumber: target.accountNumber });
      router.push('/send');
    } else if (target.kind === 'location') {
      const lookup = await api.lookupLocation(target.locationId);
      flow.reset({ lookup });
      router.push('/send/amount');
    } else {
      const found = await api.openPaymentLink(target.token);
      flow.reset({ lookup: asLookup(found), invoice: found.invoice });
      router.push('/pay/invoice');
    }
  };
}
