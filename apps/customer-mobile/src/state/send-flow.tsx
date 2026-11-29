import { createContext, type ReactNode, useContext, useRef } from 'react';
import type { Lookup, Order, PublicInvoice, Quote } from '../api/client';

/**
 * What the send flow carries between screens (spec ch. 7). It holds server answers and the
 * Idempotency-Keys of each step, never the PIN. A key is kept until its step succeeds, so a retry
 * after a lost answer replays the same request instead of paying twice.
 */
export interface SendFlow {
  accountNumber?: string;
  lookup?: Lookup;
  /** Set when paying a bill or a payment request: what is due, as the server said. */
  invoice?: PublicInvoice;
  amountMinor?: string;
  quote?: Quote;
  order?: Order;
  keys: { quote?: string | undefined; order?: string | undefined };
}

const SendFlowContext = createContext<{ current: SendFlow } | null>(null);

export function SendFlowProvider({ children }: { children: ReactNode }) {
  const ref = useRef<SendFlow>({ keys: {} });
  return <SendFlowContext.Provider value={ref}>{children}</SendFlowContext.Provider>;
}

export function useSendFlow() {
  const ref = useContext(SendFlowContext);
  if (!ref) throw new Error('SendFlowProvider missing');
  return {
    get: () => ref.current,
    update: (patch: Partial<SendFlow>) => {
      ref.current = { ...ref.current, ...patch, keys: { ...ref.current.keys, ...patch.keys } };
    },
    reset: (patch: Partial<SendFlow> = {}) => {
      ref.current = { keys: {}, ...patch };
    },
  };
}
