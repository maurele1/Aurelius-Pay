import { createContext, type ReactNode, useContext, useRef } from 'react';
import type {
  AgentPoint,
  ReservedWithdrawal,
  WithdrawalQuote,
  WithdrawalRequest,
} from '../api/client';

/**
 * What the withdrawal flow carries between screens (spec ch. 11, ADR-0009). Server answers and
 * Idempotency-Keys, never the PIN. The withdrawal code lives here only, in memory: the server
 * keeps its hash, so it cannot be shown again once this screen is left.
 */
export interface WithdrawFlow {
  point?: AgentPoint | undefined;
  amountMinor?: string | undefined;
  quote?: WithdrawalQuote | undefined;
  /** The reservation request already sent, kept to resend it as is when its answer was lost. */
  sent?: WithdrawalRequest | undefined;
  reserved?: ReservedWithdrawal | undefined;
  keys: { quote?: string | undefined; reserve?: string | undefined };
}

const WithdrawFlowContext = createContext<{ current: WithdrawFlow } | null>(null);

export function WithdrawFlowProvider({ children }: { children: ReactNode }) {
  const ref = useRef<WithdrawFlow>({ keys: {} });
  return <WithdrawFlowContext.Provider value={ref}>{children}</WithdrawFlowContext.Provider>;
}

export function useWithdrawFlow() {
  const ref = useContext(WithdrawFlowContext);
  if (!ref) throw new Error('WithdrawFlowProvider missing');
  return {
    get: () => ref.current,
    update: (patch: Partial<WithdrawFlow>) => {
      ref.current = { ...ref.current, ...patch, keys: { ...ref.current.keys, ...patch.keys } };
    },
    reset: (patch: Partial<WithdrawFlow> = {}) => {
      ref.current = { keys: {}, ...patch };
    },
  };
}
