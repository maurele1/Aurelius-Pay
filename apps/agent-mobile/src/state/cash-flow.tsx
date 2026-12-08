import { createContext, type ReactNode, useContext, useRef } from 'react';
import type { DepositQuote, DepositRequest } from '../api/client';

/**
 * What the deposit flow carries between screens (spec ch. 11). It holds server answers and the
 * Idempotency-Keys of each step, never a PIN. A key is kept until its step succeeds, so a retry
 * after a lost answer replays the same request instead of depositing twice (TC-C08).
 */
export interface CashFlow {
  tillId?: string | undefined;
  /** The till's currency, in which the operator types amounts (ADR-0026). */
  currency?: string | undefined;
  accountNumber?: string | undefined;
  amountMinor?: string | undefined;
  quote?: DepositQuote | undefined;
  /** The deposit request already sent, kept to resend it as is when its answer was lost. */
  sent?: DepositRequest | undefined;
  keys: { quote?: string | undefined; deposit?: string | undefined };
}

const CashFlowContext = createContext<{ current: CashFlow } | null>(null);

export function CashFlowProvider({ children }: { children: ReactNode }) {
  const ref = useRef<CashFlow>({ keys: {} });
  return <CashFlowContext.Provider value={ref}>{children}</CashFlowContext.Provider>;
}

export function useCashFlow() {
  const ref = useContext(CashFlowContext);
  if (!ref) throw new Error('CashFlowProvider missing');
  return {
    get: () => ref.current,
    update: (patch: Partial<CashFlow>) => {
      ref.current = { ...ref.current, ...patch, keys: { ...ref.current.keys, ...patch.keys } };
    },
    reset: (patch: Partial<CashFlow> = {}) => {
      ref.current = { keys: {}, ...patch };
    },
  };
}
