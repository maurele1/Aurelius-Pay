import { createHmac, randomBytes } from 'node:crypto';
import { stableStringify } from '../common/stable-json.js';
import { safeEqual } from '../common/tokens.js';

/** The ways to fund an account from outside (spec ch. 12, ADR-0028; same list as app.funding_methods). */
export const FUNDING_METHODS = ['MTN_MOMO', 'ORANGE_MONEY', 'CARD', 'CORRIDOR_PARTNER'] as const;
export type FundingMethod = (typeof FUNDING_METHODS)[number];

/**
 * Funding connectors built in the code. Opening a method in the operations portal picks one of
 * these; a real provider (chosen under DEC-11) needs its own connector first. SIMULATED is refused
 * for an open method in production.
 */
export const FUNDING_CONNECTORS = ['SIMULATED'] as const;
export type FundingConnectorName = (typeof FUNDING_CONNECTORS)[number];

/** What the API asks a provider to collect. Amounts are integer minor units, never floats. */
export interface CollectionRequest {
  method: FundingMethod;
  /** Our own reference, quoted back by the provider in its notice. */
  reference: string;
  currency: string;
  amountMinor: bigint;
  /** The payer's wallet number for mobile money (E.164); absent for a card or a partner. */
  payerPhone?: string | undefined;
}

export interface CollectionStarted {
  /** The provider's reference for this collection. */
  providerReference: string;
  /**
   * What the payer does next: approve on the phone (mobile money), or open the provider's hosted
   * page (card). A redirection back to the app is never a confirmation (spec ch. 12).
   */
  next: { kind: 'APPROVE_ON_PHONE' } | { kind: 'HOSTED_PAGE'; url: string };
  simulation: boolean;
}

/** A provider's notice about one collection, as received (before any matching). */
export interface FundingNotice {
  notice_id: string;
  method: FundingMethod;
  reference: string;
  provider_reference: string;
  status: 'SUCCEEDED' | 'FAILED';
  currency: string;
  amount_minor: string;
}

/**
 * A card acquirer's notice that a credited card payment was charged back (the cardholder disputed
 * it with the bank). The amount is what the acquirer takes back: the total the payer paid.
 */
export interface CardChargeback {
  chargeback_id: string;
  method: 'CARD';
  reference: string;
  provider_reference: string;
  currency: string;
  amount_minor: string;
  reason_code: string;
}

/**
 * One funding provider (spec ch. 12 "Approvisionnement et disponibilité"). Only a notice whose
 * signature the connector verified can credit an account; card data never reaches the API.
 */
export interface FundingConnector {
  readonly name: FundingConnectorName;
  readonly simulation: boolean;
  startCollection(req: CollectionRequest): Promise<CollectionStarted>;
  verifyNotice(notice: FundingNotice, signature: string | undefined): boolean;
  verifyChargeback(chargeback: CardChargeback, signature: string | undefined): boolean;
  /**
   * A corridor partner's request (beneficiary check, quote, confirmation; ADR-0031), signed over
   * its whole body. The route is part of the body, so a signature never serves another request.
   */
  verifyPartnerRequest(request: PartnerRequest, signature: string | undefined): boolean;
}

/** What a corridor partner sends, with the route it is meant for. */
export type PartnerRequest = { route: string } & Record<string, unknown>;

/**
 * SIMULATION: no MTN, Orange, card acquirer or transfer partner is connected yet (DEC-11). The
 * simulated provider starts nothing outside: it returns a reference, and its notices are signed with
 * HMAC-SHA256 under SIMULATED_FUNDING_KEY over the canonical JSON of the notice. It refuses
 * production, and so does the key (config.ts).
 */
export class SimulatedFundingConnector implements FundingConnector {
  readonly name = 'SIMULATED' as const;
  readonly simulation = true;

  constructor(private readonly opts: { appEnv: string; key: Buffer | null }) {
    if (opts.appEnv === 'production') {
      throw new Error('The SIMULATED funding connector is refused when APP_ENV=production');
    }
  }

  startCollection(req: CollectionRequest): Promise<CollectionStarted> {
    const providerReference = `SIM-${req.method}-${randomBytes(9).toString('base64url')}`;
    return Promise.resolve({
      providerReference,
      next:
        req.method === 'CARD'
          ? { kind: 'HOSTED_PAGE', url: `https://simulation.invalid/card/${providerReference}` }
          : { kind: 'APPROVE_ON_PHONE' },
      simulation: true,
    });
  }

  verifyNotice(notice: FundingNotice, signature: string | undefined): boolean {
    const key = this.opts.key;
    if (!key || !signature) return false;
    return safeEqual(signFundingMessage(key, notice), signature);
  }

  verifyChargeback(chargeback: CardChargeback, signature: string | undefined): boolean {
    const key = this.opts.key;
    if (!key || !signature) return false;
    return safeEqual(signFundingMessage(key, chargeback), signature);
  }

  verifyPartnerRequest(request: PartnerRequest, signature: string | undefined): boolean {
    const key = this.opts.key;
    if (!key || !signature) return false;
    return safeEqual(signFundingMessage(key, request), signature);
  }
}

/**
 * SIMULATION: how the simulated providers sign a notice or a chargeback (tests and the simulator
 * use it): HMAC-SHA256 over the canonical JSON of the message.
 */
export function signFundingMessage(
  key: Buffer,
  message: FundingNotice | CardChargeback | PartnerRequest,
): string {
  return `v1=${createHmac('sha256', key).update(stableStringify(message), 'utf8').digest('hex')}`;
}

export const signFundingNotice = (key: Buffer, notice: FundingNotice) =>
  signFundingMessage(key, notice);
