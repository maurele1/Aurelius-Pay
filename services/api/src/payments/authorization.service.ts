import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import type pg from 'pg';
import type { SessionPrincipal } from '../access/access.decorators.js';
import { ACCESS_POLICY } from '../access/access.policy.js';
import { PinService } from '../access/pin.service.js';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction } from '../common/db.js';
import { hashToken, newToken, safeEqual } from '../common/tokens.js';
import type { AppConfig } from '../config.js';
import { LedgerError } from '../ledger/ledger.errors.js';
import { LedgerService } from '../ledger/ledger.service.js';
import type { PostingLine } from '../ledger/ledger.types.js';
import type { InvoiceRow } from '../invoices/invoice.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import { limitsFor, PAYMENTS_POLICY, RISK_POLICY } from './payments.policy.js';
import { checkInvoiceAmount } from './payments.service.js';
import { PricingService } from './pricing.service.js';
import { quoteHash } from './quote-hash.js';
import { evaluateRisk, type RiskSignals } from './risk.js';
import {
  enqueueOutbox,
  loadOrderView,
  type OrderRow,
  type OrderView,
  type QuoteRow,
  transition,
} from './views.js';

interface ProofRow {
  id: string;
  order_id: string;
  user_id: string;
  session_id: string;
  credential_id: string;
  quote_hash: string;
  pin_token_hash: string;
  pin_version: number;
  challenge: string;
  live: boolean;
}

interface PartyRow {
  id: string;
  user_id: string | null;
  organization_id: string | null;
  status: string;
  country: string;
  legal_entity: string;
  ledger_account_id: string | null;
}

type Outcome = { status: 201 | 202; order: OrderView } | { error: ApiError };

/**
 * Payment authorization (spec ch. 6, 7, 14, 16, 18).
 *
 * 1. POST /security/pin/verify-transaction checks the PIN for one order and returns a single-use
 *    PIN verification token plus a passkey challenge derived from the order and its quote hash.
 * 2. POST /payment-orders/{id}/authorizations burns both proofs first (a failed or replayed attempt
 *    can never reuse them), verifies the passkey signature, then in ONE database transaction
 *    re-checks the order, the quote, the rules, the accounts, risk and limits, and posts debit,
 *    credit, fee and taxes together in the ledger.
 */
@Injectable()
export class AuthorizationService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly pins: PinService,
    private readonly pricing: PricingService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
  ) {}

  async verifyTransactionPin(
    session: SessionPrincipal,
    orderId: string,
    pin: string,
    correlationId: string | null,
  ) {
    const { rows } = await this.pool.query<{
      status: string;
      quote_hash: string;
      expired: boolean;
    }>(
      `SELECT o.status, q.quote_hash, q.expires_at <= now() AS expired
         FROM app.payment_orders o JOIN app.payment_quotes q ON q.id = o.quote_id
        WHERE o.id = $1 AND o.user_id = $2`,
      [orderId, session.userId],
    );
    const order = rows[0];
    if (!order) throw new ApiError('NOT_FOUND', 'Not found');
    if (order.status !== 'AWAITING_AUTHORIZATION') {
      throw new ApiError('CONFLICT', 'This order cannot be authorized', { status: order.status });
    }
    if (order.expired)
      throw new ApiError('QUOTE_EXPIRED', 'This quote has expired; request a new one');

    const pinVersion = await this.pins.verify(session.userId, pin, correlationId);

    const cred = await this.pool.query<{ credential_id: string }>(
      'SELECT credential_id FROM app.device_credentials WHERE id = $1 AND revoked_at IS NULL',
      [session.credentialId],
    );
    if (!cred.rows[0]) throw new ApiError('AUTHENTICATION_REQUIRED', 'Authentication required');

    const token = newToken('pvt');
    const nonce = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256')
      .update(`aurelius-payment-v1|${orderId}|${order.quote_hash}|${nonce}`, 'utf8')
      .digest();
    const options = await generateAuthenticationOptions({
      rpID: this.config.webauthn.rpId,
      challenge: new Uint8Array(challenge),
      userVerification: 'required',
      allowCredentials: [{ id: cred.rows[0].credential_id }],
    });
    const inserted = await this.pool.query<{ id: string; expires_at: Date }>(
      `INSERT INTO app.transaction_proofs (order_id, user_id, session_id, credential_id, quote_hash,
         pin_token_hash, pin_version, challenge, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(secs => $9))
       RETURNING id, expires_at`,
      [
        orderId,
        session.userId,
        session.sessionId,
        session.credentialId,
        order.quote_hash,
        token.hash,
        pinVersion,
        options.challenge,
        PAYMENTS_POLICY.proofTtlSeconds,
      ],
    );
    await this.audit.record({
      actorUserId: session.userId,
      action: 'PAYMENT_PIN_VERIFIED',
      objectType: 'payment_order',
      objectId: orderId,
      correlationId,
    });
    return {
      order_id: orderId,
      quote_hash: order.quote_hash,
      challenge_id: inserted.rows[0]!.id,
      pin_verification_token: token.token,
      expires_at: inserted.rows[0]!.expires_at.toISOString(),
      options,
    };
  }

  async authorize(
    session: SessionPrincipal,
    orderId: string,
    input: {
      quoteHash: string;
      challengeId: string;
      pinVerificationToken: string;
      deviceAssertion: AuthenticationResponseJSON;
    },
    correlationId: string | null,
  ): Promise<{ status: 201 | 202; order: OrderView }> {
    // 1. Burn the proof before anything else: one attempt per proof, success or not.
    const burnt = await this.pool.query<ProofRow>(
      `UPDATE app.transaction_proofs SET consumed_at = now()
        WHERE id = $1 AND user_id = $2 AND session_id = $3 AND consumed_at IS NULL
        RETURNING id, order_id, user_id, session_id, credential_id, quote_hash, pin_token_hash,
                  pin_version, challenge, expires_at > now() AS live`,
      [input.challengeId, session.userId, session.sessionId],
    );
    const proof = burnt.rows[0];
    if (
      !proof ||
      !proof.live ||
      proof.order_id !== orderId ||
      proof.user_id !== session.userId ||
      proof.session_id !== session.sessionId ||
      !safeEqual(proof.pin_token_hash, hashToken(input.pinVerificationToken)) ||
      proof.quote_hash !== input.quoteHash
    ) {
      throw authorizationRequired();
    }
    const pinNow = await this.pool.query<{ version: number; blocked: boolean }>(
      'SELECT version, blocked FROM app.pin_verifiers WHERE user_id = $1',
      [session.userId],
    );
    if (pinNow.rows[0]?.version !== proof.pin_version || pinNow.rows[0].blocked) {
      throw authorizationRequired();
    }

    // 2. The passkey of this session's device must sign the challenge bound to this quote.
    await this.verifyDeviceAssertion(proof, input.deviceAssertion);

    // 3. Commit or record a refusal, in one transaction.
    const outcome = await inTransaction(this.pool, (db) =>
      this.execute(db, session, orderId, proof.quote_hash, correlationId),
    );
    if ('error' in outcome) throw outcome.error;
    return outcome;
  }

  private async verifyDeviceAssertion(proof: ProofRow, response: AuthenticationResponseJSON) {
    const { rows } = await this.pool.query<{
      credential_id: string;
      public_key: Buffer;
      sign_count: string;
      transports: string[];
    }>(
      `SELECT credential_id, public_key, sign_count, transports FROM app.device_credentials
        WHERE id = $1 AND revoked_at IS NULL`,
      [proof.credential_id],
    );
    const cred = rows[0];
    if (!cred || response.id !== cred.credential_id) throw authorizationRequired();
    const verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: proof.challenge,
      expectedOrigin: [...this.config.webauthn.origins],
      expectedRPID: this.config.webauthn.rpId,
      requireUserVerification: true,
      credential: {
        id: cred.credential_id,
        publicKey: new Uint8Array(cred.public_key),
        counter: Number(cred.sign_count),
        transports: cred.transports,
      },
    }).catch(() => ({ verified: false as const }));
    if (!verification.verified) throw authorizationRequired();
    await this.pool.query(
      'UPDATE app.device_credentials SET sign_count = GREATEST(sign_count, $2), last_used_at = now() WHERE id = $1',
      [proof.credential_id, verification.authenticationInfo.newCounter],
    );
  }

  private async execute(
    db: pg.PoolClient,
    session: SessionPrincipal,
    orderId: string,
    proofQuoteHash: string,
    correlationId: string | null,
  ): Promise<Outcome> {
    const actor = { actorUserId: session.userId, correlationId };
    const { rows } = await db.query<OrderRow>(
      'SELECT * FROM app.payment_orders WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [orderId, session.userId],
    );
    const order = rows[0];
    if (!order) throw new ApiError('NOT_FOUND', 'Not found');
    if (order.status !== 'AWAITING_AUTHORIZATION') {
      throw new ApiError('CONFLICT', 'This order cannot be authorized', { status: order.status });
    }

    const q = (
      await db.query<QuoteRow & { expired: boolean }>(
        'SELECT *, expires_at <= now() AS expired FROM app.payment_quotes WHERE id = $1',
        [order.quote_id],
      )
    ).rows[0]!;
    if (q.expired) {
      await transition(db, order, 'EXPIRED', 'QUOTE_EXPIRED', {
        ...actor,
        reason: 'QUOTE_EXPIRED',
      });
      return { error: new ApiError('QUOTE_EXPIRED', 'This quote has expired; request a new one') };
    }
    if (recomputeHash(q) !== q.quote_hash || q.quote_hash !== proofQuoteHash) {
      // Stored quote altered behind the API's back: refuse, never pay a different quote.
      throw new ApiError('QUOTE_CHANGED', 'The quote changed; request a new quote');
    }

    // An invoice is locked before the accounts (same order everywhere: order, invoice, accounts,
    // balances), and what remains due is checked again here, in the transaction of the posting.
    let invoice: InvoiceRow | undefined;
    if (order.invoice_id) {
      invoice = (
        await db.query<InvoiceRow>('SELECT * FROM app.invoices WHERE id = $1 FOR UPDATE', [
          order.invoice_id,
        ])
      ).rows[0]!;
      try {
        checkInvoiceAmount(invoice, BigInt(q.principal_minor), q.currency);
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        await transition(db, order, 'FAILED', 'INVOICE_NOT_PAYABLE', {
          ...actor,
          reason: 'INVOICE_NOT_PAYABLE',
        });
        return { error: err };
      }
    }

    // A tontine contribution is locked next (order, contribution, accounts): still due, still to
    // this beneficiary and amount, and not being paid by another order (ADR-0012). The database
    // checks it again when the order completes.
    if (order.contribution_id) {
      const refused = await contributionRefusal(db, order, q);
      if (refused) {
        await transition(db, order, 'FAILED', 'CONTRIBUTION_NOT_PAYABLE', {
          ...actor,
          reason: 'CONTRIBUTION_NOT_PAYABLE',
        });
        return {
          error: new ApiError('CONFLICT', 'This contribution cannot be paid', { reason: refused }),
        };
      }
    }

    // A payment request is locked next (order, request, accounts): still open, not expired and
    // not being paid by another order (ADR-0019). The database checks it again on completion.
    if (order.payment_request_id) {
      const refused = await requestRefusal(db, order, true);
      if (refused) {
        await transition(db, order, 'FAILED', 'REQUEST_NOT_PAYABLE', {
          ...actor,
          reason: 'REQUEST_NOT_PAYABLE',
        });
        return {
          error: new ApiError('CONFLICT', 'This payment request cannot be paid', {
            reason: 'REQUEST_NOT_PAYABLE',
            request_status: refused,
          }),
        };
      }
    }

    // A proximity session is locked at the same place (ADR-0020): still READY and not paid by
    // another order. Its window bounds the order's creation, not the PIN: the database checks on
    // completion that the order was created in time.
    if (order.proximity_session_id) {
      const refused = await sessionRefusal(db, order);
      if (refused) {
        await transition(db, order, 'FAILED', 'SESSION_NOT_PAYABLE', {
          ...actor,
          reason: 'SESSION_NOT_PAYABLE',
        });
        return {
          error: new ApiError('CONFLICT', 'This session is no longer active', {
            reason: 'SESSION_NOT_ACTIVE',
            session_status: refused,
          }),
        };
      }
    }

    const accounts = await db.query<PartyRow>(
      `SELECT id, user_id, organization_id, status, country, legal_entity, ledger_account_id
         FROM app.payment_accounts WHERE id IN ($1, $2) ORDER BY id FOR SHARE`,
      [q.payer_account_id, q.payee_account_id],
    );
    const payer = accounts.rows.find((a) => a.id === q.payer_account_id)!;
    const payee = accounts.rows.find((a) => a.id === q.payee_account_id)!;

    // New rule version since the quote (or rule withdrawn): new quote, new authorization (ch. 7).
    if (!(await this.rulesUnchanged(db, q, payer.country))) {
      await transition(db, order, 'EXPIRED', 'QUOTE_CHANGED', {
        ...actor,
        reason: 'QUOTE_CHANGED',
      });
      return { error: new ApiError('QUOTE_CHANGED', 'Fees or taxes changed; request a new quote') };
    }

    const total = BigInt(q.total_debit_minor);
    const payeeLedger = payee.ledger_account_id;
    if (payee.status !== 'ACTIVE' || !payeeLedger) {
      await transition(db, order, 'FAILED', 'BENEFICIARY_UNAVAILABLE', {
        ...actor,
        reason: 'BENEFICIARY_UNAVAILABLE',
      });
      return {
        error: new ApiError('BENEFICIARY_UNAVAILABLE', 'This account cannot receive payments'),
      };
    }

    const signals = await this.signals(db, session, payer, payee.id, total);
    const decision = evaluateRisk(signals);
    await db.query(
      `INSERT INTO app.risk_decisions (order_id, outcome, policy_version, reasons, signals)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        order.id,
        decision.outcome,
        decision.policyVersion,
        decision.reasons,
        JSON.stringify(signals, bigintJson),
      ],
    );
    await db.query('UPDATE app.payment_orders SET risk_outcome = $2 WHERE id = $1', [
      order.id,
      decision.outcome,
    ]);

    if (decision.outcome === 'DENY') {
      await transition(db, order, 'FAILED', 'RISK_DENIED', {
        ...actor,
        reason: 'ACCOUNT_RESTRICTED',
      });
      return { error: new ApiError('ACCOUNT_RESTRICTED', 'This account cannot send payments') };
    }
    if (decision.outcome === 'STEP_UP') {
      // Proofs are spent; the payer signs in again with the passkey, then authorizes again.
      return {
        error: new ApiError(
          'ADDITIONAL_VERIFICATION_REQUIRED',
          'Sign in again with your passkey, then confirm this payment',
          { required: 'RECENT_PASSKEY_LOGIN' },
        ),
      };
    }
    if (decision.outcome === 'REVIEW') {
      const hold = await this.ledgerCall(
        () =>
          this.ledger.hold(
            {
              reference: `payment:${order.id}:review`,
              accountId: payer.ledger_account_id!,
              amountMinor: total,
              orderRef: order.id,
              reason: 'RISK_REVIEW',
              expiresAt: new Date(Date.now() + PAYMENTS_POLICY.reviewHoldSeconds * 1000),
            },
            db,
          ),
        total,
      );
      await transition(db, order, 'AWAITING_REVIEW', 'RISK_REVIEW', {
        ...actor,
        reason: 'RISK_REVIEW',
        set: { hold_id: hold.holdId },
      });
      await enqueueOutbox(db, {
        topic: 'payment.review_pending',
        aggregateType: 'payment_order',
        aggregateId: order.id,
        dedupeKey: `${order.id}:review`,
        payload: { order_id: order.id, user_id: session.userId },
      });
      return { status: 202, order: (await loadOrderView(db, order.id, session.userId))! };
    }

    // ALLOW: limits, then the ledger posting, in this same transaction.
    await this.complete(db, order, q, payer, payee, invoice, actor, null);
    return { status: 201, order: (await loadOrderView(db, order.id, session.userId))! };
  }

  /**
   * A fraud analyst approved a held order (ADR-0014): in the caller's transaction, which already
   * recorded the CAPTURE decision, the order goes on with the money held for it. The invoice, the
   * contribution and the beneficiary are checked again and the limits are consumed now; if one of
   * them refuses, the hold is released and the order fails with that reason.
   */
  async captureReview(
    db: Queryable,
    order: OrderRow,
    actor: { actorUserId: string; correlationId: string | null },
  ): Promise<{ status: 'COMPLETED' } | { status: 'FAILED'; reason: string }> {
    const q = (
      await db.query<QuoteRow>('SELECT * FROM app.payment_quotes WHERE id = $1', [order.quote_id])
    ).rows[0]!;
    const fail = async (reason: string) => {
      await this.ledger.releaseHold(order.hold_id!, db);
      await transition(db, order, 'FAILED', reason, { ...actor, reason });
      await enqueueOutbox(db, {
        topic: 'payment.review_failed',
        aggregateType: 'payment_order',
        aggregateId: order.id,
        dedupeKey: `${order.id}:review_failed`,
        payload: { order_id: order.id, user_id: order.user_id },
      });
      return { status: 'FAILED' as const, reason };
    };
    let invoice: InvoiceRow | undefined;
    if (order.invoice_id) {
      invoice = (
        await db.query<InvoiceRow>('SELECT * FROM app.invoices WHERE id = $1 FOR UPDATE', [
          order.invoice_id,
        ])
      ).rows[0]!;
      try {
        checkInvoiceAmount(invoice, BigInt(q.principal_minor), q.currency);
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        return fail('INVOICE_NOT_PAYABLE');
      }
    }
    if (order.contribution_id && (await contributionRefusal(db, order, q))) {
      return fail('CONTRIBUTION_NOT_PAYABLE');
    }
    // Authorized before the request expired: the review may end after it (ADR-0019).
    if (order.payment_request_id && (await requestRefusal(db, order, false))) {
      return fail('REQUEST_NOT_PAYABLE');
    }
    if (order.proximity_session_id && (await sessionRefusal(db, order))) {
      return fail('SESSION_NOT_PAYABLE');
    }
    const accounts = await db.query<PartyRow>(
      `SELECT id, user_id, organization_id, status, country, legal_entity, ledger_account_id
         FROM app.payment_accounts WHERE id IN ($1, $2) ORDER BY id FOR SHARE`,
      [q.payer_account_id, q.payee_account_id],
    );
    const payer = accounts.rows.find((a) => a.id === q.payer_account_id)!;
    const payee = accounts.rows.find((a) => a.id === q.payee_account_id)!;
    if (payee.status !== 'ACTIVE' || !payee.ledger_account_id) {
      return fail('BENEFICIARY_UNAVAILABLE');
    }
    await db.query('SAVEPOINT review_limits');
    try {
      await this.consumeLimits(db, payer.id, q.currency, BigInt(q.total_debit_minor));
      await db.query('RELEASE SAVEPOINT review_limits');
    } catch (err) {
      if (!(err instanceof ApiError) || err.code !== 'LIMIT_EXCEEDED') throw err;
      await db.query('ROLLBACK TO SAVEPOINT review_limits');
      return fail('LIMIT_EXCEEDED');
    }
    await this.complete(db, order, q, payer, payee, invoice, actor, order.hold_id, true);
    return { status: 'COMPLETED' };
  }

  /** A fraud analyst refused a held order: the money held returns to the payer. */
  async releaseReview(
    db: Queryable,
    order: OrderRow,
    actor: { actorUserId: string; correlationId: string | null },
  ): Promise<void> {
    await this.ledger.releaseHold(order.hold_id!, db);
    await transition(db, order, 'FAILED', 'RISK_REJECTED', { ...actor, reason: 'RISK_REJECTED' });
    await enqueueOutbox(db, {
      topic: 'payment.review_rejected',
      aggregateType: 'payment_order',
      aggregateId: order.id,
      dedupeKey: `${order.id}:review_rejected`,
      payload: { order_id: order.id, user_id: order.user_id },
    });
  }

  /**
   * Limits, the posting (or the capture of the review hold: the money held is the money paid,
   * never a second debit), the invoice or contribution, and the notifications.
   */
  private async complete(
    db: Queryable,
    order: OrderRow,
    q: QuoteRow,
    payer: PartyRow,
    payee: PartyRow,
    invoice: InvoiceRow | undefined,
    actor: { actorUserId: string | null; correlationId: string | null },
    holdId: string | null,
    limitsConsumed = false,
  ): Promise<void> {
    const total = BigInt(q.total_debit_minor);
    const payeeLedger = payee.ledger_account_id!;
    if (!limitsConsumed) await this.consumeLimits(db, payer.id, q.currency, total);
    await transition(db, order, 'AUTHORIZED', 'AUTHORIZED', {
      ...actor,
      set: { authorized_at: new Date() },
    });
    await transition(db, order, 'PROCESSING', 'POSTING_STARTED', actor);
    const lines = await this.postingLines(
      db,
      q,
      payer.legal_entity,
      payer.ledger_account_id!,
      payeeLedger,
    );
    const date = await businessDate(db);
    const posted = await this.ledgerCall(
      async () =>
        holdId
          ? this.ledger.captureHold(
              { holdId, reference: `payment:${order.id}`, businessDate: date, lines },
              db,
            )
          : this.ledger.post(
              {
                reference: `payment:${order.id}`,
                legalEntity: payer.legal_entity,
                currency: q.currency,
                businessDate: date,
                originOrderRef: order.id,
                lines,
              },
              db,
            ),
      total,
    );
    await transition(db, order, 'COMPLETED', 'POSTED', {
      ...actor,
      reference: `payment:${order.id}`,
      set: { journal_transaction_id: posted.transactionId, completed_at: new Date() },
    });
    if (invoice) await this.recordInvoicePayment(db, invoice, order.id, q.principal_minor);
    await enqueueOutbox(db, {
      topic: 'payment.sent',
      aggregateType: 'payment_order',
      aggregateId: order.id,
      dedupeKey: `${order.id}:payer`,
      payload: { order_id: order.id, user_id: payer.user_id! },
    });
    // A person is notified of a payment received; an organization sees it as a collection.
    await enqueueOutbox(
      db,
      payee.user_id
        ? {
            topic: 'payment.received',
            aggregateType: 'payment_order',
            aggregateId: order.id,
            dedupeKey: `${order.id}:payee`,
            payload: { order_id: order.id, user_id: payee.user_id },
          }
        : {
            topic: 'payment.collected',
            aggregateType: 'payment_order',
            aggregateId: order.id,
            dedupeKey: `${order.id}:payee`,
            payload: { order_id: order.id, organization_id: payee.organization_id! },
          },
    );
    await this.audit.record(
      { ...actor, action: 'PAYMENT_COMPLETED', objectType: 'payment_order', objectId: order.id },
      db,
    );
  }

  /**
   * The payment applied to the invoice, in the posting's transaction (the database adds it to the
   * paid amount and refuses an overpayment). The biller's confirmation comes later, from the
   * worker: money settled and bill confirmed are two states (spec ch. 9, TC-D04).
   */
  private async recordInvoicePayment(
    db: Queryable,
    invoice: InvoiceRow,
    orderId: string,
    amountMinor: string,
  ): Promise<void> {
    const confirms = invoice.biller_id
      ? (
          await db.query<{ confirms_payments: boolean }>(
            'SELECT confirms_payments FROM app.billers WHERE id = $1',
            [invoice.biller_id],
          )
        ).rows[0]!.confirms_payments
      : false;
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO app.invoice_payments (invoice_id, order_id, amount_minor, biller_status)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [invoice.id, orderId, amountMinor, confirms ? 'PENDING' : 'NOT_REQUIRED'],
    );
    if (confirms) {
      await enqueueOutbox(db, {
        topic: 'invoice.payment_recorded',
        aggregateType: 'invoice_payment',
        aggregateId: rows[0]!.id,
        dedupeKey: rows[0]!.id,
        payload: { invoice_payment_id: rows[0]!.id, invoice_id: invoice.id },
      });
    }
  }

  private async rulesUnchanged(db: Queryable, q: QuoteRow, country: string): Promise<boolean> {
    try {
      const rules = await this.pricing.resolve(
        {
          operationType: q.operation_type,
          country,
          currency: q.currency,
          principalMinor: BigInt(q.principal_minor),
        },
        db,
      );
      const now = rules.taxes.map((t) => t.id).sort();
      const then = q.taxes.map((t) => t.tax_rule_id).sort();
      return (
        rules.fee.id === q.fee_rule_id &&
        now.length === then.length &&
        now.every((id, i) => id === then[i])
      );
    } catch (err) {
      if (err instanceof ApiError && err.code === 'PRICING_NOT_CONFIGURED') return false;
      throw err;
    }
  }

  private async postingLines(
    db: Queryable,
    q: QuoteRow,
    legalEntity: string,
    payerLedger: string,
    payeeLedger: string,
  ): Promise<PostingLine[]> {
    const lines: PostingLine[] = [
      {
        accountId: payerLedger,
        side: 'DEBIT',
        amountMinor: BigInt(q.total_debit_minor),
        businessRef: 'TOTAL_DEBIT',
      },
      {
        accountId: payeeLedger,
        side: 'CREDIT',
        amountMinor: BigInt(q.recipient_credit_minor),
        businessRef: 'PRINCIPAL',
      },
    ];
    const fee = BigInt(q.fee_minor);
    if (fee > 0n) {
      const feeAccount = await this.ledger.systemAccount(
        {
          legalEntity,
          currency: q.currency,
          family: 'FEE_REVENUE',
          code: `FEE_REVENUE:${q.operation_type}`,
        },
        db,
      );
      lines.push({ accountId: feeAccount, side: 'CREDIT', amountMinor: fee, businessRef: 'FEE' });
    }
    for (const t of q.taxes) {
      const amount = BigInt(t.amount_minor);
      if (amount === 0n) continue;
      // Collected taxes are liabilities per tax and collector, separate from revenue (ch. 13).
      const taxAccount = await this.ledger.systemAccount(
        {
          legalEntity,
          currency: q.currency,
          family: 'TAX_PAYABLE',
          code: `TAX_PAYABLE:${t.tax_code}:${t.collector}`,
        },
        db,
      );
      lines.push({
        accountId: taxAccount,
        side: 'CREDIT',
        amountMinor: amount,
        businessRef: `TAX:${t.tax_code}@${t.version}`,
      });
    }
    return lines;
  }

  /** Cumulative limits, checked and consumed atomically on locked counter rows (no check-then-debit). */
  async consumeLimits(db: Queryable, accountId: string, currency: string, total: bigint) {
    const { rows: acct } = await db.query<{ country: string }>(
      'SELECT country FROM app.payment_accounts WHERE id = $1',
      [accountId],
    );
    const limits = acct[0] ? limitsFor(acct[0].country, currency) : undefined;
    if (!limits) {
      throw new ApiError('PRICING_NOT_CONFIGURED', 'This operation is not available yet', {
        component: 'LIMITS',
      });
    }
    if (total > limits.perOperationMinor)
      throw limitExceeded('PER_OPERATION', limits.perOperationMinor);
    for (const [kind, max] of [
      ['DAY', limits.dailyMinor],
      ['MONTH', limits.monthlyMinor],
    ] as const) {
      const { rowCount } = await db.query(
        `INSERT INTO app.limit_counters (payment_account_id, period_kind, period_start, used_minor)
         VALUES ($1, $2,
                 CASE $2 WHEN 'DAY' THEN (now() AT TIME ZONE app.account_time_zone($1))::date
                         ELSE date_trunc('month', now() AT TIME ZONE app.account_time_zone($1))::date END,
                 $3)
         ON CONFLICT (payment_account_id, period_kind, period_start) DO UPDATE
           SET used_minor = app.limit_counters.used_minor + EXCLUDED.used_minor, updated_at = now()
           WHERE app.limit_counters.used_minor + EXCLUDED.used_minor <= $4
         RETURNING used_minor`,
        [accountId, kind, total.toString(), max.toString()],
      );
      if (rowCount !== 1 || total > max)
        throw limitExceeded(kind === 'DAY' ? 'DAILY' : 'MONTHLY', max);
    }
  }

  async signals(
    db: Queryable,
    session: SessionPrincipal,
    payer: { id: string; user_id: string | null; status: string; ledger_account_id: string | null },
    payeeId: string,
    total: bigint,
  ): Promise<RiskSignals> {
    const available = payer.ledger_account_id
      ? (await this.ledger.getBalance(payer.ledger_account_id, db)).availableMinor
      : 0n;
    const window = RISK_POLICY.recentSecurityChangeSeconds;
    const { rows } = await db.query<{
      first_payment: boolean;
      debits_1h: string;
      debits_24h: string;
      recent_change: boolean;
    }>(
      `SELECT
         NOT EXISTS (SELECT 1 FROM app.payment_orders
                      WHERE payer_account_id = $1 AND payee_account_id = $2 AND status = 'COMPLETED') AS first_payment,
         (SELECT coalesce(sum(total_debit_minor), 0) FROM app.payment_orders
           WHERE payer_account_id = $1 AND status = 'COMPLETED' AND completed_at > now() - interval '1 hour') AS debits_1h,
         (SELECT coalesce(sum(total_debit_minor), 0) FROM app.payment_orders
           WHERE payer_account_id = $1 AND status = 'COMPLETED' AND completed_at > now() - interval '24 hours') AS debits_24h,
         (SELECT u.recovered_at > now() - make_interval(secs => $4)
                 OR EXISTS (SELECT 1 FROM app.audit_events a
                             WHERE a.actor_user_id = u.id AND a.action IN ('PIN_CHANGED', 'PIN_RESET_AFTER_RECOVERY')
                               AND a.at > now() - make_interval(secs => $4))
                 OR EXISTS (SELECT 1 FROM app.device_credentials d
                             WHERE d.user_id = u.id AND d.created_at > now() - make_interval(secs => $4)
                               AND d.created_at > (SELECT min(created_at) FROM app.device_credentials WHERE user_id = u.id))
            FROM app.users u WHERE u.id = $3) AS recent_change`,
      [payer.id, payeeId, payer.user_id, window],
    );
    const r = rows[0]!;
    return {
      totalDebitMinor: total,
      availableMinor: available,
      payerActive: payer.status === 'ACTIVE',
      firstPaymentToPayee: r.first_payment,
      recentSecurityChange: r.recent_change === true,
      debits1hMinor: BigInt(r.debits_1h),
      debits24hMinor: BigInt(r.debits_24h),
      recentPasskeyLogin:
        Date.now() - session.authenticatedAt.getTime() <= ACCESS_POLICY.recentAuthSeconds * 1000,
    };
  }

  /** Maps the ledger's refusal to the public code, with the total the payer needs (ch. 18). */
  private async ledgerCall<T>(fn: () => Promise<T>, total: bigint): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof LedgerError && err.code === 'INSUFFICIENT_FUNDS') {
        throw new ApiError(
          'INSUFFICIENT_FUNDS',
          'Insufficient funds for this payment, fees and taxes included',
          { total_debit_minor: total.toString() },
        );
      }
      if (err instanceof LedgerError && err.code === 'ACCOUNT_RESTRICTED') {
        throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot send payments');
      }
      throw err;
    }
  }
}

function recomputeHash(q: QuoteRow): string {
  return quoteHash({
    quoteId: q.id,
    operationType: q.operation_type,
    payerAccountId: q.payer_account_id,
    payeeAccountId: q.payee_account_id,
    currency: q.currency,
    principalMinor: BigInt(q.principal_minor),
    feeMinor: BigInt(q.fee_minor),
    feeRuleId: q.fee_rule_id,
    taxes: q.taxes.map((t) => ({
      taxRuleId: t.tax_rule_id,
      taxCode: t.tax_code,
      version: t.version,
      amountMinor: BigInt(t.amount_minor),
    })),
    totalDebitMinor: BigInt(q.total_debit_minor),
    recipientCreditMinor: BigInt(q.recipient_credit_minor),
    expiresAt: q.expires_at,
    invoiceId: q.invoice_id,
    merchantLocationId: q.merchant_location_id,
    contributionId: q.contribution_id,
    paymentRequestId: q.payment_request_id,
    proximitySessionId: q.proximity_session_id,
  });
}

/** Why the proximity session of this order may not be paid now (its status), or null. Locks it. */
async function sessionRefusal(db: Queryable, order: OrderRow): Promise<string | null> {
  const { rows } = await db.query<{ status: string; other_order: boolean }>(
    `SELECT s.status,
            EXISTS (SELECT 1 FROM app.payment_orders o
                     WHERE o.proximity_session_id = s.id AND o.id <> $2
                       AND o.status IN ('AWAITING_REVIEW', 'AUTHORIZED', 'PROCESSING', 'COMPLETED'))
              AS other_order
       FROM app.proximity_sessions s WHERE s.id = $1 FOR UPDATE`,
    [order.proximity_session_id, order.id],
  );
  const s = rows[0];
  if (!s) return 'NOT_FOUND';
  if (s.status !== 'READY') return s.status;
  if (s.other_order) return 'COMPLETED';
  return null;
}

/**
 * Why the request of this order may not be paid now (its effective status), or null when it may.
 * Locks the request row; `checkExpiry` is false when a held payment is approved after review.
 */
async function requestRefusal(
  db: Queryable,
  order: OrderRow,
  checkExpiry: boolean,
): Promise<string | null> {
  const { rows } = await db.query<{ status: string; expired: boolean; other_order: boolean }>(
    `SELECT r.status, r.expires_at <= now() AS expired,
            EXISTS (SELECT 1 FROM app.payment_orders o
                     WHERE o.payment_request_id = r.id AND o.id <> $2
                       AND o.status IN ('AWAITING_REVIEW', 'AUTHORIZED', 'PROCESSING', 'COMPLETED'))
              AS other_order
       FROM app.payment_requests r WHERE r.id = $1 FOR UPDATE`,
    [order.payment_request_id, order.id],
  );
  const r = rows[0];
  if (!r) return 'NOT_FOUND';
  if (r.status !== 'OPEN') return r.status;
  if (r.other_order) return 'PAID';
  if (checkExpiry && r.expired) return 'EXPIRED';
  return null;
}

/** Why a contribution order may not be paid now, or null when it may. */
async function contributionRefusal(
  db: Queryable,
  order: OrderRow,
  q: QuoteRow,
): Promise<string | null> {
  const { rows } = await db.query<{
    status: string;
    amount_minor: string;
    beneficiary_account_id: string;
    open: boolean;
    other_order: boolean;
  }>(
    `SELECT c.status, c.amount_minor, b.payment_account_id AS beneficiary_account_id,
            s.opens_on <= app.group_today(c.group_id) AS open,
            EXISTS (SELECT 1 FROM app.payment_orders o
                     WHERE o.contribution_id = c.id AND o.id <> $2
                       AND o.status IN ('AWAITING_REVIEW', 'AUTHORIZED', 'PROCESSING')) AS other_order
       FROM app.contributions c
       JOIN app.contribution_schedules s ON s.id = c.schedule_id
       JOIN app.group_memberships b ON b.id = s.beneficiary_membership_id
      WHERE c.id = $1
        FOR UPDATE OF c`,
    [order.contribution_id, order.id],
  );
  const c = rows[0];
  if (!c) return 'CONTRIBUTION_NOT_PAYABLE';
  if (c.status === 'PAID' || c.other_order) return 'ALREADY_PAID';
  if (!c.open) return 'NOT_OPEN_YET';
  if (c.amount_minor !== q.principal_minor || c.beneficiary_account_id !== q.payee_account_id) {
    return 'RULES_CHANGED';
  }
  return null;
}

export async function businessDate(db: Queryable): Promise<string> {
  const { rows } = await db.query<{ d: string }>(
    `SELECT to_char(now() AT TIME ZONE app.accounting_time_zone(), 'YYYY-MM-DD') AS d`,
  );
  return rows[0]!.d;
}

function authorizationRequired(): ApiError {
  return new ApiError('AUTHORIZATION_REQUIRED', 'Confirm this payment again with your PIN');
}

function limitExceeded(limit: string, max: bigint): ApiError {
  return new ApiError('LIMIT_EXCEEDED', 'This payment exceeds a limit of your account', {
    limit,
    max_minor: max.toString(),
  });
}

function bigintJson(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}
