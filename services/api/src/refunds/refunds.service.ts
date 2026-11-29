import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import type pg from 'pg';
import type { SessionPrincipal } from '../access/access.decorators.js';
import { PinService } from '../access/pin.service.js';
import { ApiError } from '../common/api-error.js';
import { AuditService, type Queryable } from '../common/audit.service.js';
import { inTransaction, isUniqueViolation } from '../common/db.js';
import { hashToken, newToken, safeEqual } from '../common/tokens.js';
import type { AppConfig } from '../config.js';
import { LedgerError } from '../ledger/ledger.errors.js';
import { LedgerService } from '../ledger/ledger.service.js';
import type { PostingLine } from '../ledger/ledger.types.js';
import { type Membership, OrganizationsService } from '../organizations/organizations.service.js';
import { can } from '../organizations/roles.js';
import { businessDate } from '../payments/authorization.service.js';
import { displayName, maskAccountNumber } from '../payments/beneficiaries.service.js';
import { PAYMENTS_POLICY } from '../payments/payments.policy.js';
import { price } from '../payments/pricing.js';
import { PricingService } from '../payments/pricing.service.js';
import { quoteHash } from '../payments/quote-hash.js';
import { enqueueOutbox, type StoredTax, taxesView } from '../payments/views.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import { REFUNDS_POLICY } from './refunds.policy.js';

type RefundStatus = 'AWAITING_AUTHORIZATION' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'EXPIRED';

/** The payment being refunded, with the organization that received it. */
interface OriginalRow {
  id: string;
  status: string;
  currency: string;
  principal_minor: string;
  fee_minor: string;
  tax_total_minor: string;
  payer_account_id: string;
  payee_account_id: string;
  organization_id: string | null;
  location_id: string | null;
  refunded_minor: string;
}

interface RefundQuoteRow {
  id: string;
  organization_id: string;
  prepared_by: string;
  original_order_id: string;
  payer_account_id: string;
  payee_account_id: string;
  currency: string;
  principal_minor: string;
  fee_minor: string;
  tax_total_minor: string;
  total_debit_minor: string;
  recipient_credit_minor: string;
  fee_rule_id: string;
  taxes: StoredTax[];
  placeholder_pricing: boolean;
  requires_second_approver: boolean;
  reason: string;
  quote_hash: string;
  expires_at: Date;
}

interface RefundOrderRow {
  id: string;
  refund_quote_id: string;
  organization_id: string;
  original_order_id: string;
  prepared_by: string;
  requires_second_approver: boolean;
  payer_account_id: string;
  payee_account_id: string;
  currency: string;
  principal_minor: string;
  fee_minor: string;
  tax_total_minor: string;
  total_debit_minor: string;
  status: RefundStatus;
  status_reason: string | null;
  approved_by: string | null;
  journal_transaction_id: string | null;
  expires_at: Date;
  completed_at: Date | null;
  created_at: Date;
}

interface ProofRow {
  id: string;
  refund_order_id: string;
  user_id: string;
  session_id: string;
  credential_id: string;
  quote_hash: string;
  pin_token_hash: string;
  pin_version: number;
  challenge: string;
  live: boolean;
}

const ORIGINAL_SELECT = `
  SELECT o.id, o.status, o.currency, o.principal_minor, o.fee_minor, o.tax_total_minor,
         o.payer_account_id, o.payee_account_id, pa.organization_id,
         coalesce(o.merchant_location_id, i.location_id) AS location_id,
         (SELECT coalesce(sum(r.principal_minor), 0) FROM app.refund_orders r
           WHERE r.original_order_id = o.id AND r.status = 'COMPLETED')::text AS refunded_minor
    FROM app.payment_orders o
    JOIN app.payment_accounts pa ON pa.id = o.payee_account_id
    LEFT JOIN app.invoices i ON i.id = o.invoice_id`;

/**
 * Refunds (spec ch. 8, 13, 14, 18; ADR-0007). A refund is a new order linked to a completed
 * payment, from the organization that received it back to the account that paid it, never to an
 * account typed by anyone. It returns the principal only (Marc's decision 2): the original fee and
 * taxes stay collected, and the receipt says so (TC-E05). The sum of refunds never exceeds the
 * original principal, checked under lock and again by the database (TC-B08). Above a threshold
 * the preparer cannot approve; the approver confirms with their own PIN and the passkey of their
 * portal session.
 */
@Injectable()
export class RefundsService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly orgs: OrganizationsService,
    private readonly pins: PinService,
    private readonly pricing: PricingService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
  ) {}

  // ------------------------------------------------------------------------------------------
  // Preparing
  // ------------------------------------------------------------------------------------------

  /** POST /payment-orders/{id}/refund-quotes: what would be refunded, and who must approve. */
  async createQuote(
    userId: string,
    originalOrderId: string,
    input: { amountMinor: bigint; reason: string },
  ) {
    return inTransaction(this.pool, async (db) => {
      const original = await this.original(db, originalOrderId);
      // Only a member of the organization that was paid may even learn the payment exists.
      if (!original?.organization_id) throw new ApiError('NOT_FOUND', 'Not found');
      const m = await this.orgs.require(userId, original.organization_id, 'refunds.prepare', db);
      inScope(m, original.location_id);
      this.orgs.requireActive(m);
      if (original.status !== 'COMPLETED') {
        throw new ApiError('CONFLICT', 'Only a completed payment can be refunded', {
          status: original.status,
        });
      }
      const refundable = BigInt(original.principal_minor) - BigInt(original.refunded_minor);
      if (input.amountMinor > refundable) throw beyondRefundable(refundable);

      const accounts = await this.accounts(
        db,
        original.payee_account_id,
        original.payer_account_id,
      );
      const org = accounts.get(original.payee_account_id)!;
      const payee = accounts.get(original.payer_account_id)!;
      if (org.status !== 'ACTIVE' || !org.ledger_account_id) {
        throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot send payments');
      }
      if (payee.status !== 'ACTIVE' || !payee.ledger_account_id) {
        throw new ApiError('BENEFICIARY_UNAVAILABLE', 'This account cannot receive payments');
      }
      const threshold = REFUNDS_POLICY.secondApproverAboveMinor[original.currency];
      if (threshold === undefined) {
        throw new ApiError('PRICING_NOT_CONFIGURED', 'This operation is not available yet', {
          component: 'REFUND_APPROVAL',
        });
      }
      const rules = await this.pricing.resolve(
        {
          operationType: 'REFUND',
          country: org.country,
          currency: original.currency,
          principalMinor: input.amountMinor,
        },
        db,
      );
      const b = price(input.amountMinor, rules.fee, rules.taxes);
      const id = randomUUID();
      const expiresAt = new Date(Date.now() + REFUNDS_POLICY.quoteTtlSeconds * 1000);
      const placeholder = rules.fee.placeholder || rules.taxes.some((t) => t.placeholder);
      const requiresSecond = input.amountMinor > threshold;
      const hash = quoteHash({
        quoteId: id,
        operationType: 'REFUND',
        payerAccountId: org.id,
        payeeAccountId: payee.id,
        currency: original.currency,
        principalMinor: b.principalMinor,
        feeMinor: b.feeMinor,
        feeRuleId: rules.fee.id,
        taxes: b.taxes,
        totalDebitMinor: b.totalDebitMinor,
        recipientCreditMinor: b.recipientCreditMinor,
        expiresAt,
        originalOrderId: original.id,
      });
      const storedTaxes: StoredTax[] = b.taxes.map((t) => ({
        tax_rule_id: t.taxRuleId,
        tax_code: t.taxCode,
        version: t.version,
        collector: t.collector,
        base: t.base,
        amount_minor: t.amountMinor.toString(),
      }));
      await db.query(
        `INSERT INTO app.refund_quotes (id, organization_id, prepared_by, original_order_id,
           payer_account_id, payee_account_id, currency, principal_minor, fee_minor, tax_total_minor,
           total_debit_minor, recipient_credit_minor, fee_rule_id, taxes, placeholder_pricing,
           requires_second_approver, reason, quote_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
        [
          id,
          original.organization_id,
          userId,
          original.id,
          org.id,
          payee.id,
          original.currency,
          b.principalMinor.toString(),
          b.feeMinor.toString(),
          b.taxTotalMinor.toString(),
          b.totalDebitMinor.toString(),
          b.recipientCreditMinor.toString(),
          rules.fee.id,
          JSON.stringify(storedTaxes),
          placeholder,
          requiresSecond,
          input.reason,
          hash,
          expiresAt,
        ],
      );
      return {
        refund_quote_id: id,
        original_order_id: original.id,
        organization_id: original.organization_id,
        currency: original.currency,
        recipient: recipientView(payee),
        original: originalView(original),
        principal_minor: b.principalMinor.toString(),
        fee_minor: b.feeMinor.toString(),
        fee_rule_version: `${rules.fee.ruleCode}@${rules.fee.version}`,
        taxes: taxesView(storedTaxes),
        tax_total_minor: b.taxTotalMinor.toString(),
        total_debit_minor: b.totalDebitMinor.toString(),
        recipient_credit_minor: b.recipientCreditMinor.toString(),
        not_refunded: notRefunded(original),
        requires_second_approver: requiresSecond,
        reason: input.reason,
        quote_hash: hash,
        expires_at: expiresAt.toISOString(),
        simulation: placeholder,
      };
    });
  }

  /** POST /refund-orders: the preparer turns the quote into an order awaiting approval. */
  async createOrder(userId: string, quoteId: string, correlationId: string | null) {
    return inTransaction(this.pool, async (db) => {
      const { rows } = await db.query<RefundQuoteRow & { expired: boolean }>(
        `SELECT *, expires_at <= now() AS expired FROM app.refund_quotes
          WHERE id = $1 AND prepared_by = $2`,
        [quoteId, userId],
      );
      const q = rows[0];
      if (!q) throw new ApiError('NOT_FOUND', 'Not found');
      const m = await this.orgs.require(userId, q.organization_id, 'refunds.prepare', db);
      const original = (await this.original(db, q.original_order_id))!;
      inScope(m, original.location_id);
      this.orgs.requireActive(m);
      if (q.expired) {
        throw new ApiError('QUOTE_EXPIRED', 'This quote has expired; request a new one');
      }
      const id = randomUUID();
      await db.query('SAVEPOINT create_refund');
      try {
        await db.query(
          `INSERT INTO app.refund_orders (id, refund_quote_id, organization_id, original_order_id,
             prepared_by, requires_second_approver, payer_account_id, payee_account_id, currency,
             principal_minor, fee_minor, tax_total_minor, total_debit_minor, status, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'AWAITING_AUTHORIZATION',
                   now() + make_interval(secs => $14))`,
          [
            id,
            q.id,
            q.organization_id,
            q.original_order_id,
            userId,
            q.requires_second_approver,
            q.payer_account_id,
            q.payee_account_id,
            q.currency,
            q.principal_minor,
            q.fee_minor,
            q.tax_total_minor,
            q.total_debit_minor,
            REFUNDS_POLICY.orderTtlSeconds,
          ],
        );
      } catch (err) {
        await db.query('ROLLBACK TO SAVEPOINT create_refund');
        if (isUniqueViolation(err, 'refund_orders_refund_quote_id_key')) {
          throw new ApiError('CONFLICT', 'An order already exists for this quote');
        }
        throw err;
      }
      await event(db, id, null, 'AWAITING_AUTHORIZATION', 'REFUND_PREPARED', {
        actorUserId: userId,
        correlationId,
      });
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'REFUND_PREPARED',
          objectType: 'refund_order',
          objectId: id,
          correlationId,
        },
        db,
      );
      return (await this.view(db, id, userId, m))!;
    });
  }

  // ------------------------------------------------------------------------------------------
  // Reading
  // ------------------------------------------------------------------------------------------

  async get(userId: string, refundId: string) {
    await this.expireStale();
    const orgId = await this.orgOf(refundId);
    if (!orgId) throw new ApiError('NOT_FOUND', 'Not found');
    const m = await this.orgs.require(userId, orgId, 'refunds.prepare');
    const view = await this.view(this.pool, refundId, userId, m);
    if (!view) throw new ApiError('NOT_FOUND', 'Not found');
    return view;
  }

  /** The refunds of an organization: a cashier sees those of its own location only. */
  async list(
    userId: string,
    orgId: string,
    filter: {
      status?: RefundStatus | undefined;
      originalOrderId?: string | undefined;
      limit: number;
    },
  ) {
    await this.expireStale();
    const m = await this.orgs.require(userId, orgId, 'refunds.prepare');
    const { rows } = await this.pool.query<{ id: string }>(
      `SELECT r.id FROM app.refund_orders r
         JOIN app.payment_orders o ON o.id = r.original_order_id
         LEFT JOIN app.invoices i ON i.id = o.invoice_id
        WHERE r.organization_id = $1
          AND ($2::uuid IS NULL OR coalesce(o.merchant_location_id, i.location_id) = $2)
          AND ($3::text IS NULL OR r.status = $3)
          AND ($4::uuid IS NULL OR r.original_order_id = $4)
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT $5`,
      [orgId, scopeOf(m), filter.status ?? null, filter.originalOrderId ?? null, filter.limit],
    );
    const refunds = [];
    for (const r of rows) refunds.push((await this.view(this.pool, r.id, userId, m))!);
    return { refunds };
  }

  // ------------------------------------------------------------------------------------------
  // Approving: the approver's PIN, then the passkey of the approver's portal session
  // ------------------------------------------------------------------------------------------

  async verifyPin(
    session: SessionPrincipal,
    refundId: string,
    pin: string,
    correlationId: string | null,
  ) {
    await this.expireStale();
    const orgId = await this.orgOf(refundId);
    if (!orgId) throw new ApiError('NOT_FOUND', 'Not found');
    const m = await this.orgs.require(session.userId, orgId, 'refunds.prepare');
    const { rows } = await this.pool.query<RefundOrderRow & { quote_hash: string }>(
      `SELECT r.*, q.quote_hash FROM app.refund_orders r
         JOIN app.refund_quotes q ON q.id = r.refund_quote_id WHERE r.id = $1`,
      [refundId],
    );
    const refund = rows[0]!;
    const original = (await this.original(this.pool, refund.original_order_id))!;
    inScope(m, original.location_id);
    // Rights first: a refused approver spends no PIN attempt.
    checkApprover(m, refund, session.userId);
    if (refund.status !== 'AWAITING_AUTHORIZATION') {
      throw new ApiError('CONFLICT', 'This refund cannot be approved', { status: refund.status });
    }

    const pinVersion = await this.pins.verify(session.userId, pin, correlationId);
    const cred = await this.pool.query<{ credential_id: string }>(
      'SELECT credential_id FROM app.device_credentials WHERE id = $1 AND revoked_at IS NULL',
      [session.credentialId],
    );
    if (!cred.rows[0]) throw new ApiError('AUTHENTICATION_REQUIRED', 'Authentication required');

    const token = newToken('pvt');
    const nonce = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256')
      .update(`aurelius-refund-v1|${refundId}|${refund.quote_hash}|${nonce}`, 'utf8')
      .digest();
    const options = await generateAuthenticationOptions({
      rpID: this.config.webauthn.rpId,
      challenge: new Uint8Array(challenge),
      userVerification: 'required',
      allowCredentials: [{ id: cred.rows[0].credential_id }],
    });
    const inserted = await this.pool.query<{ id: string; expires_at: Date }>(
      `INSERT INTO app.refund_proofs (refund_order_id, user_id, session_id, credential_id,
         quote_hash, pin_token_hash, pin_version, challenge, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(secs => $9))
       RETURNING id, expires_at`,
      [
        refundId,
        session.userId,
        session.sessionId,
        session.credentialId,
        refund.quote_hash,
        token.hash,
        pinVersion,
        options.challenge,
        PAYMENTS_POLICY.proofTtlSeconds,
      ],
    );
    await this.audit.record({
      actorUserId: session.userId,
      action: 'REFUND_PIN_VERIFIED',
      objectType: 'refund_order',
      objectId: refundId,
      correlationId,
    });
    return {
      refund_order_id: refundId,
      quote_hash: refund.quote_hash,
      challenge_id: inserted.rows[0]!.id,
      pin_verification_token: token.token,
      expires_at: inserted.rows[0]!.expires_at.toISOString(),
      options,
    };
  }

  async authorize(
    session: SessionPrincipal,
    refundId: string,
    input: {
      quoteHash: string;
      challengeId: string;
      pinVerificationToken: string;
      deviceAssertion: AuthenticationResponseJSON;
    },
    correlationId: string | null,
  ) {
    // 1. Burn the proof first: one attempt per proof, success or not.
    const burnt = await this.pool.query<ProofRow>(
      `UPDATE app.refund_proofs SET consumed_at = now()
        WHERE id = $1 AND user_id = $2 AND session_id = $3 AND consumed_at IS NULL
        RETURNING id, refund_order_id, user_id, session_id, credential_id, quote_hash,
                  pin_token_hash, pin_version, challenge, expires_at > now() AS live`,
      [input.challengeId, session.userId, session.sessionId],
    );
    const proof = burnt.rows[0];
    if (
      !proof ||
      !proof.live ||
      proof.refund_order_id !== refundId ||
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
    // 2. The passkey of this portal session signs the challenge bound to this refund.
    await this.verifyDeviceAssertion(proof, input.deviceAssertion);

    // 3. Re-check everything and post, in one transaction.
    const outcome = await inTransaction(this.pool, (db) =>
      this.execute(db, session.userId, refundId, proof.quote_hash, correlationId),
    );
    if ('error' in outcome) throw outcome.error;
    return outcome.view;
  }

  private async execute(
    db: pg.PoolClient,
    userId: string,
    refundId: string,
    proofQuoteHash: string,
    correlationId: string | null,
  ): Promise<{ view: unknown } | { error: ApiError }> {
    const actor = { actorUserId: userId, correlationId };
    const refund = (
      await db.query<RefundOrderRow & { expired: boolean }>(
        'SELECT *, expires_at <= now() AS expired FROM app.refund_orders WHERE id = $1 FOR UPDATE',
        [refundId],
      )
    ).rows[0];
    if (!refund) throw new ApiError('NOT_FOUND', 'Not found');
    // The approver's rights now, not when the PIN was checked (a revoked member cannot approve).
    const m = await this.orgs.require(userId, refund.organization_id, 'refunds.prepare', db);
    checkApprover(m, refund, userId);
    this.orgs.requireActive(m);
    if (refund.status !== 'AWAITING_AUTHORIZATION') {
      throw new ApiError('CONFLICT', 'This refund cannot be approved', { status: refund.status });
    }
    if (refund.expired) {
      await setStatus(db, refund, 'EXPIRED', 'REFUND_EXPIRED', { ...actor, reason: 'EXPIRED' });
      return { error: new ApiError('QUOTE_EXPIRED', 'This refund expired; prepare a new one') };
    }
    const q = (
      await db.query<RefundQuoteRow>('SELECT * FROM app.refund_quotes WHERE id = $1', [
        refund.refund_quote_id,
      ])
    ).rows[0]!;
    if (recomputeHash(q) !== q.quote_hash || q.quote_hash !== proofQuoteHash) {
      throw new ApiError('QUOTE_CHANGED', 'The refund changed; prepare a new one');
    }

    // Lock order: refund, original payment, accounts, balances. Refunds of one payment are
    // serialized on the payment's row, so their sum is checked against committed refunds only.
    await db.query('SELECT 1 FROM app.payment_orders WHERE id = $1 FOR UPDATE', [
      refund.original_order_id,
    ]);
    const original = (await this.original(db, refund.original_order_id))!;
    const refundable = BigInt(original.principal_minor) - BigInt(original.refunded_minor);
    if (BigInt(refund.principal_minor) > refundable) {
      await setStatus(db, refund, 'FAILED', 'REFUND_EXCEEDS_REFUNDABLE', {
        ...actor,
        reason: 'REFUND_EXCEEDS_REFUNDABLE',
      });
      return { error: beyondRefundable(refundable) };
    }

    const accounts = await this.accounts(
      db,
      refund.payer_account_id,
      refund.payee_account_id,
      true,
    );
    const org = accounts.get(refund.payer_account_id)!;
    const payee = accounts.get(refund.payee_account_id)!;
    if (!(await this.rulesUnchanged(db, q, org.country))) {
      await setStatus(db, refund, 'EXPIRED', 'QUOTE_CHANGED', {
        ...actor,
        reason: 'QUOTE_CHANGED',
      });
      return {
        error: new ApiError('QUOTE_CHANGED', 'Fees or taxes changed; prepare a new refund'),
      };
    }
    if (org.status !== 'ACTIVE' || !org.ledger_account_id) {
      throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot send payments');
    }
    if (payee.status !== 'ACTIVE' || !payee.ledger_account_id) {
      // Never to another account (spec ch. 8): the refund fails and the support team takes over.
      await setStatus(db, refund, 'FAILED', 'BENEFICIARY_UNAVAILABLE', {
        ...actor,
        reason: 'BENEFICIARY_UNAVAILABLE',
      });
      return {
        error: new ApiError('BENEFICIARY_UNAVAILABLE', 'This account cannot receive payments'),
      };
    }

    const total = BigInt(q.total_debit_minor);
    const posted = await ledgerCall(
      async () =>
        this.ledger.post(
          {
            reference: `refund:${refund.id}`,
            legalEntity: org.legal_entity,
            currency: q.currency,
            businessDate: await businessDate(db),
            originOrderRef: refund.id,
            lines: await this.postingLines(
              db,
              q,
              org.legal_entity,
              org.ledger_account_id!,
              payee.ledger_account_id!,
            ),
          },
          db,
        ),
      total,
    );
    await setStatus(db, refund, 'COMPLETED', 'POSTED', {
      ...actor,
      reference: `refund:${refund.id}`,
      set: {
        approved_by: userId,
        journal_transaction_id: posted.transactionId,
        completed_at: new Date(),
      },
    });
    if (payee.user_id) {
      await enqueueOutbox(db, {
        topic: 'refund.received',
        aggregateType: 'refund_order',
        aggregateId: refund.id,
        dedupeKey: `${refund.id}:payee`,
        payload: { refund_order_id: refund.id, user_id: payee.user_id },
      });
    }
    await this.audit.record(
      { ...actor, action: 'REFUND_COMPLETED', objectType: 'refund_order', objectId: refund.id },
      db,
    );
    return { view: (await this.view(db, refund.id, userId, m))! };
  }

  // ------------------------------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------------------------------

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
      // Refunds are approved from the Business portal only.
      expectedOrigin: [...this.config.webauthn.businessOrigins],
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

  private async original(db: Queryable, orderId: string): Promise<OriginalRow | undefined> {
    return (await db.query<OriginalRow>(`${ORIGINAL_SELECT} WHERE o.id = $1`, [orderId])).rows[0];
  }

  private async orgOf(refundId: string): Promise<string | undefined> {
    const { rows } = await this.pool.query<{ organization_id: string }>(
      'SELECT organization_id FROM app.refund_orders WHERE id = $1',
      [refundId],
    );
    return rows[0]?.organization_id;
  }

  private async accounts(db: Queryable, a: string, b: string, lock = false) {
    const { rows } = await db.query<AccountRow>(
      `SELECT pa.id, pa.user_id, pa.status, pa.country, pa.legal_entity, pa.ledger_account_id,
              pa.account_number, pp.given_name, pp.family_name
         FROM app.payment_accounts pa LEFT JOIN app.person_profiles pp ON pp.user_id = pa.user_id
        WHERE pa.id IN ($1, $2) ORDER BY pa.id${lock ? ' FOR SHARE OF pa' : ''}`,
      [a, b],
    );
    return new Map(rows.map((r) => [r.id, r]));
  }

  private async rulesUnchanged(db: Queryable, q: RefundQuoteRow, country: string) {
    try {
      const rules = await this.pricing.resolve(
        {
          operationType: 'REFUND',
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
    q: RefundQuoteRow,
    legalEntity: string,
    orgLedger: string,
    payeeLedger: string,
  ): Promise<PostingLine[]> {
    const lines: PostingLine[] = [
      {
        accountId: orgLedger,
        side: 'DEBIT',
        amountMinor: BigInt(q.total_debit_minor),
        businessRef: 'TOTAL_DEBIT',
      },
      {
        accountId: payeeLedger,
        side: 'CREDIT',
        amountMinor: BigInt(q.recipient_credit_minor),
        businessRef: 'REFUND_PRINCIPAL',
      },
    ];
    const fee = BigInt(q.fee_minor);
    if (fee > 0n) {
      const feeAccount = await this.ledger.systemAccount(
        { legalEntity, currency: q.currency, family: 'FEE_REVENUE', code: 'FEE_REVENUE:REFUND' },
        db,
      );
      lines.push({ accountId: feeAccount, side: 'CREDIT', amountMinor: fee, businessRef: 'FEE' });
    }
    for (const t of q.taxes) {
      const amount = BigInt(t.amount_minor);
      if (amount === 0n) continue;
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

  /** Refunds still waiting after their delay become EXPIRED; nothing was debited. */
  private async expireStale(): Promise<void> {
    await this.pool.query(
      `WITH expired AS (
         UPDATE app.refund_orders SET status = 'EXPIRED', status_reason = 'EXPIRED', updated_at = now()
          WHERE status = 'AWAITING_AUTHORIZATION' AND expires_at <= now()
         RETURNING id)
       INSERT INTO app.refund_order_events (refund_order_id, from_status, to_status, event)
       SELECT id, 'AWAITING_AUTHORIZATION', 'EXPIRED', 'REFUND_EXPIRED' FROM expired`,
    );
  }

  private async view(db: Queryable, refundId: string, userId: string, m: Membership) {
    const { rows } = await db.query<
      RefundOrderRow & { quote_hash: string; reason: string; placeholder_pricing: boolean }
    >(
      `SELECT r.*, q.quote_hash, q.reason, q.placeholder_pricing
         FROM app.refund_orders r JOIN app.refund_quotes q ON q.id = r.refund_quote_id
        WHERE r.id = $1 AND r.organization_id = $2`,
      [refundId, m.organizationId],
    );
    const r = rows[0];
    if (!r) return undefined;
    const original = (await this.original(db, r.original_order_id))!;
    if (scopeOf(m) && original.location_id !== scopeOf(m)) return undefined;
    const payee = (await this.accounts(db, r.payee_account_id, r.payee_account_id)).get(
      r.payee_account_id,
    )!;
    let canApprove = r.status === 'AWAITING_AUTHORIZATION';
    try {
      checkApprover(m, r, userId);
    } catch {
      canApprove = false;
    }
    return {
      refund_order_id: r.id,
      refund_quote_id: r.refund_quote_id,
      original_order_id: r.original_order_id,
      organization_id: r.organization_id,
      status: r.status,
      status_reason: r.status_reason,
      currency: r.currency,
      principal_minor: r.principal_minor,
      fee_minor: r.fee_minor,
      tax_total_minor: r.tax_total_minor,
      total_debit_minor: r.total_debit_minor,
      recipient: recipientView(payee),
      original: originalView(original),
      // What this refund does not return (TC-E05): said on the receipt, never implied.
      not_refunded: notRefunded(original),
      notice_key: 'refund.principal_only',
      reason: r.reason,
      requires_second_approver: r.requires_second_approver,
      prepared_by_me: r.prepared_by === userId,
      approved_by_me: r.approved_by === userId,
      can_approve: canApprove,
      quote_hash: r.quote_hash,
      expires_at: r.expires_at.toISOString(),
      created_at: r.created_at.toISOString(),
      completed_at: r.completed_at?.toISOString() ?? null,
      simulation: r.placeholder_pricing,
    };
  }
}

interface AccountRow {
  id: string;
  user_id: string | null;
  status: string;
  country: string;
  legal_entity: string;
  ledger_account_id: string | null;
  account_number: string;
  given_name: string | null;
  family_name: string | null;
}

/** A cashier acts on the payments of its own location only. */
function scopeOf(m: Membership): string | null {
  return can(m.role, 'locations.view_all') ? null : m.locationId;
}

function inScope(m: Membership, locationId: string | null): void {
  const scope = scopeOf(m);
  if (scope && scope !== locationId) throw new ApiError('NOT_FOUND', 'Not found');
}

/** Who may approve: an owner or a manager, and never the preparer when a second person is required. */
function checkApprover(
  m: Membership,
  refund: { prepared_by: string; requires_second_approver: boolean },
  userId: string,
): void {
  if (!can(m.role, 'refunds.approve')) {
    throw new ApiError('PERMISSION_DENIED', 'Permission denied');
  }
  if (refund.requires_second_approver && refund.prepared_by === userId) {
    throw new ApiError('PERMISSION_DENIED', 'Another member must approve this refund', {
      reason: 'SECOND_APPROVER_REQUIRED',
    });
  }
}

function recipientView(a: AccountRow) {
  return {
    display_name: a.given_name ? displayName(a.given_name, a.family_name!) : null,
    account_number_masked: maskAccountNumber(a.account_number),
  };
}

function originalView(o: OriginalRow) {
  const refunded = BigInt(o.refunded_minor);
  return {
    order_id: o.id,
    principal_minor: o.principal_minor,
    fee_minor: o.fee_minor,
    tax_total_minor: o.tax_total_minor,
    refunded_minor: refunded.toString(),
    refundable_minor: (BigInt(o.principal_minor) - refunded).toString(),
  };
}

function notRefunded(o: OriginalRow) {
  return { fee_minor: o.fee_minor, tax_total_minor: o.tax_total_minor };
}

async function event(
  db: Queryable,
  refundId: string,
  from: RefundStatus | null,
  to: RefundStatus,
  name: string,
  opts: { actorUserId: string | null; correlationId: string | null; reference?: string | null },
) {
  await db.query(
    `INSERT INTO app.refund_order_events (refund_order_id, from_status, to_status, event,
       actor_user_id, correlation_id, reference)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [refundId, from, to, name, opts.actorUserId, opts.correlationId, opts.reference ?? null],
  );
}

async function setStatus(
  db: Queryable,
  refund: { id: string; status: RefundStatus },
  to: RefundStatus,
  name: string,
  opts: {
    actorUserId: string | null;
    correlationId: string | null;
    reason?: string | null;
    reference?: string | null;
    set?: Record<string, unknown>;
  },
) {
  const extra = Object.entries(opts.set ?? {});
  const assignments = extra.map(([col], i) => `${col} = $${i + 4}`);
  await db.query(
    `UPDATE app.refund_orders
        SET status = $2, status_reason = $3, updated_at = now()${assignments.length ? ', ' + assignments.join(', ') : ''}
      WHERE id = $1`,
    [refund.id, to, opts.reason ?? null, ...extra.map(([, v]) => v)],
  );
  await event(db, refund.id, refund.status, to, name, opts);
}

function recomputeHash(q: RefundQuoteRow): string {
  return quoteHash({
    quoteId: q.id,
    operationType: 'REFUND',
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
    originalOrderId: q.original_order_id,
  });
}

function beyondRefundable(refundable: bigint): ApiError {
  return new ApiError('VALIDATION_FAILED', 'This amount is more than what can be refunded', {
    fields: ['amount_minor'],
    refundable_minor: refundable.toString(),
  });
}

function authorizationRequired(): ApiError {
  return new ApiError('AUTHORIZATION_REQUIRED', 'Confirm this refund again with your PIN');
}

async function ledgerCall<T>(fn: () => Promise<T>, total: bigint): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof LedgerError && err.code === 'INSUFFICIENT_FUNDS') {
      throw new ApiError('INSUFFICIENT_FUNDS', 'The business account cannot cover this refund', {
        total_debit_minor: total.toString(),
      });
    }
    if (err instanceof LedgerError && err.code === 'ACCOUNT_RESTRICTED') {
      throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot send payments');
    }
    throw err;
  }
}
