import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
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
import { sha256Hex, stableStringify } from '../common/stable-json.js';
import { hashToken, newToken, safeEqual } from '../common/tokens.js';
import type { AppConfig } from '../config.js';
import { LedgerError } from '../ledger/ledger.errors.js';
import { LedgerService } from '../ledger/ledger.service.js';
import type { PostingLine } from '../ledger/ledger.types.js';
import type { Membership } from '../organizations/organizations.service.js';
import { can } from '../organizations/roles.js';
import { businessDate } from '../payments/authorization.service.js';
import { displayName, maskAccountNumber } from '../payments/beneficiaries.service.js';
import { PAYMENTS_POLICY } from '../payments/payments.policy.js';
import { applyRate, price, type Rounding } from '../payments/pricing.js';
import { PricingService } from '../payments/pricing.service.js';
import { enqueueOutbox, type StoredTax, taxesView } from '../payments/views.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import { AGENT_LIMITS_POLICY, AGENTS_POLICY } from './agents.policy.js';
import { type AgentProfile, AgentsService } from './agents.service.js';
import type { TillRow } from './tills.service.js';

interface QuoteRow {
  id: string;
  organization_id: string;
  location_id: string;
  till_id: string;
  operator_user_id: string;
  float_ledger_account_id: string;
  customer_account_id: string;
  currency: string;
  principal_minor: string;
  fee_minor: string;
  tax_total_minor: string;
  cash_in_minor: string;
  recipient_credit_minor: string;
  fee_rule_id: string;
  taxes: StoredTax[];
  commission_rule_id: string;
  commission_minor: string;
  placeholder_pricing: boolean;
  quote_hash: string;
  expires_at: Date;
  created_at: Date;
}

interface OperationRow {
  id: string;
  kind: 'DEPOSIT';
  deposit_quote_id: string;
  organization_id: string;
  location_id: string;
  till_id: string;
  operator_user_id: string;
  customer_account_id: string;
  currency: string;
  principal_minor: string;
  fee_minor: string;
  tax_total_minor: string;
  cash_in_minor: string;
  commission_minor: string;
  status: string;
  receipt_number: string;
  completed_at: Date | null;
  created_at: Date;
}

interface CustomerRow {
  id: string;
  user_id: string;
  status: string;
  currency: string;
  ledger_account_id: string | null;
  account_number: string;
  given_name: string;
  family_name: string;
}

interface CommissionRule {
  id: string;
  fixed_minor: string;
  rate_bp: number;
  cap_minor: string | null;
  rounding: Rounding;
  placeholder: boolean;
}

interface ProofRow {
  id: string;
  deposit_quote_id: string;
  credential_id: string;
  quote_hash: string;
  pin_token_hash: string;
  pin_version: number;
  challenge: string;
  live: boolean;
}

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const newReceiptNumber = () =>
  `DP-${Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')}`;

/**
 * Cash deposits at an agent (spec ch. 11 "Dépôt d'espèces", ch. 15 example B; ADR-0008).
 * The operator, at its own open till, identifies the customer's account, gets a quote, counts the
 * cash and confirms with its own PIN and the passkey of its agent app. No customer PIN is asked:
 * it is an incoming credit (TC-C07). One ledger transaction debits the agent float and credits the
 * customer; the float can never go below zero, so there is no credit without float (TC-C01). A
 * quote makes at most one deposit, and the Idempotency-Key replays it after a network loss (TC-C08).
 * The agent's commission is posted on its own transaction.
 */
@Injectable()
export class DepositsService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly agents: AgentsService,
    private readonly pins: PinService,
    private readonly pricing: PricingService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
  ) {}

  /** POST /cash-deposit-quotes */
  async createQuote(
    userId: string,
    input: { tillId: string; accountNumber: string; amountMinor: bigint },
  ) {
    return inTransaction(this.pool, async (db) => {
      const { till, profile } = await this.operatorTill(db, userId, input.tillId, false);
      // Each quote shows a customer's short name: limited per operator, like beneficiary lookups.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('deposit-quote:' || $1, 0))", [
        userId,
      ]);
      const recent = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM app.cash_deposit_quotes
          WHERE operator_user_id = $1 AND created_at > now() - interval '1 hour'`,
        [userId],
      );
      if (recent.rows[0]!.n >= AGENTS_POLICY.depositQuotesPerHour) {
        throw new ApiError('RATE_LIMITED', 'Too many deposit quotes; try again later');
      }
      const customer = await this.customerByNumber(db, input.accountNumber);
      if (!customer || customer.status !== 'ACTIVE' || customer.currency !== till.currency) {
        throw new ApiError('BENEFICIARY_UNAVAILABLE', 'This account cannot receive a deposit');
      }
      const country = await orgCountry(db, till.organization_id);
      const rules = await this.pricing.resolve(
        {
          operationType: 'CASH_DEPOSIT',
          country,
          currency: till.currency,
          principalMinor: input.amountMinor,
        },
        db,
      );
      const commissionRule = await this.commissionRule(db, country, till.currency);
      const b = price(input.amountMinor, rules.fee, rules.taxes);
      const commission = commissionOf(commissionRule, b.principalMinor);
      await this.checkLimits(db, till, b.principalMinor);
      // Step 3 of spec ch. 11: the agent's electronic float must cover the deposit.
      const float = await this.ledger.getBalance(profile.float_ledger_account_id, db);
      if (float.availableMinor < b.totalDebitMinor) throw noFloat();

      const id = randomUUID();
      const expiresAt = new Date(Date.now() + AGENTS_POLICY.depositQuoteTtlSeconds * 1000);
      const storedTaxes: StoredTax[] = b.taxes.map((t) => ({
        tax_rule_id: t.taxRuleId,
        tax_code: t.taxCode,
        version: t.version,
        collector: t.collector,
        base: t.base,
        amount_minor: t.amountMinor.toString(),
      }));
      const placeholder =
        rules.fee.placeholder ||
        rules.taxes.some((t) => t.placeholder) ||
        commissionRule.placeholder;
      const row: QuoteRow = {
        id,
        organization_id: till.organization_id,
        location_id: till.location_id,
        till_id: till.id,
        operator_user_id: userId,
        float_ledger_account_id: profile.float_ledger_account_id,
        customer_account_id: customer.id,
        currency: till.currency,
        principal_minor: b.principalMinor.toString(),
        fee_minor: b.feeMinor.toString(),
        tax_total_minor: b.taxTotalMinor.toString(),
        cash_in_minor: b.totalDebitMinor.toString(),
        recipient_credit_minor: b.recipientCreditMinor.toString(),
        fee_rule_id: rules.fee.id,
        taxes: storedTaxes,
        commission_rule_id: commissionRule.id,
        commission_minor: commission.toString(),
        placeholder_pricing: placeholder,
        quote_hash: '',
        expires_at: expiresAt,
        created_at: new Date(),
      };
      row.quote_hash = depositQuoteHash(row);
      await db.query(
        `INSERT INTO app.cash_deposit_quotes (id, organization_id, location_id, till_id,
           operator_user_id, float_ledger_account_id, customer_account_id, currency, principal_minor,
           fee_minor, tax_total_minor, cash_in_minor, recipient_credit_minor, fee_rule_id, taxes,
           commission_rule_id, commission_minor, placeholder_pricing, quote_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
                 $19, $20)`,
        [
          row.id,
          row.organization_id,
          row.location_id,
          row.till_id,
          row.operator_user_id,
          row.float_ledger_account_id,
          row.customer_account_id,
          row.currency,
          row.principal_minor,
          row.fee_minor,
          row.tax_total_minor,
          row.cash_in_minor,
          row.recipient_credit_minor,
          row.fee_rule_id,
          JSON.stringify(row.taxes),
          row.commission_rule_id,
          row.commission_minor,
          row.placeholder_pricing,
          row.quote_hash,
          row.expires_at,
        ],
      );
      return {
        cash_deposit_quote_id: id,
        till_id: till.id,
        agent_point_id: till.location_id,
        recipient: recipientView(customer),
        currency: row.currency,
        principal_minor: row.principal_minor,
        fee_minor: row.fee_minor,
        fee_rule_version: `${rules.fee.ruleCode}@${rules.fee.version}`,
        taxes: taxesView(storedTaxes),
        tax_total_minor: row.tax_total_minor,
        /** Cash the operator receives from the customer. */
        cash_in_minor: row.cash_in_minor,
        recipient_credit_minor: row.recipient_credit_minor,
        commission_minor: row.commission_minor,
        /** An incoming credit: the customer never gives a PIN at the agent (TC-C07, TC-C10). */
        customer_pin_required: false,
        quote_hash: row.quote_hash,
        expires_at: expiresAt.toISOString(),
        simulation: placeholder,
      };
    });
  }

  /** POST /cash-deposit-quotes/{id}/pin-verifications: the operator's own PIN. */
  async verifyPin(
    session: SessionPrincipal,
    quoteId: string,
    pin: string,
    correlationId: string | null,
  ) {
    const q = await this.quoteOf(this.pool, quoteId, session.userId);
    const { profile, m } = await this.agents.requireMember(
      session.userId,
      q.organization_id,
      'cash.operate',
    );
    const point = await this.agents.point(this.pool, m, q.location_id);
    this.agents.requireServing(m, profile, point);
    if (q.expires_at.getTime() <= Date.now()) {
      throw new ApiError('QUOTE_EXPIRED', 'This quote has expired; request a new one');
    }
    if (await this.operationOfQuote(this.pool, quoteId)) {
      throw new ApiError('CONFLICT', 'This deposit was already made');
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
      .update(`aurelius-cash-deposit-v1|${quoteId}|${q.quote_hash}|${nonce}`, 'utf8')
      .digest();
    const options = await generateAuthenticationOptions({
      rpID: this.config.webauthn.rpId,
      challenge: new Uint8Array(challenge),
      userVerification: 'required',
      allowCredentials: [{ id: cred.rows[0].credential_id }],
    });
    const inserted = await this.pool.query<{ id: string; expires_at: Date }>(
      `INSERT INTO app.cash_proofs (deposit_quote_id, user_id, session_id, credential_id,
         quote_hash, pin_token_hash, pin_version, challenge, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(secs => $9))
       RETURNING id, expires_at`,
      [
        quoteId,
        session.userId,
        session.sessionId,
        session.credentialId,
        q.quote_hash,
        token.hash,
        pinVersion,
        options.challenge,
        PAYMENTS_POLICY.proofTtlSeconds,
      ],
    );
    await this.audit.record({
      actorUserId: session.userId,
      action: 'CASH_DEPOSIT_PIN_VERIFIED',
      objectType: 'cash_deposit_quote',
      objectId: quoteId,
      correlationId,
    });
    return {
      cash_deposit_quote_id: quoteId,
      quote_hash: q.quote_hash,
      challenge_id: inserted.rows[0]!.id,
      pin_verification_token: token.token,
      expires_at: inserted.rows[0]!.expires_at.toISOString(),
      options,
    };
  }

  /** POST /cash-operations (kind DEPOSIT): the proofs, then one transaction that posts it. */
  async deposit(
    session: SessionPrincipal,
    input: {
      quoteId: string;
      quoteHash: string;
      challengeId: string;
      pinVerificationToken: string;
      deviceAssertion: AuthenticationResponseJSON;
    },
    correlationId: string | null,
  ) {
    // 1. Burn the proof first: one attempt per proof, success or not.
    const burnt = await this.pool.query<ProofRow>(
      `UPDATE app.cash_proofs SET consumed_at = now()
        WHERE id = $1 AND user_id = $2 AND session_id = $3 AND consumed_at IS NULL
        RETURNING id, deposit_quote_id, credential_id, quote_hash, pin_token_hash, pin_version,
                  challenge, expires_at > now() AS live`,
      [input.challengeId, session.userId, session.sessionId],
    );
    const proof = burnt.rows[0];
    if (
      !proof ||
      !proof.live ||
      proof.deposit_quote_id !== input.quoteId ||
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
    // 2. The passkey of this agent session signs the challenge bound to this quote.
    await this.verifyDeviceAssertion(proof, input.deviceAssertion);
    // 3. Re-check everything and post, in one transaction.
    return inTransaction(this.pool, (db) =>
      this.execute(db, session.userId, input.quoteId, proof.quote_hash, correlationId),
    );
  }

  /** GET /cash-operations/{id}: the agent's view, or the customer's own (agent and point only). */
  async get(session: SessionPrincipal, operationId: string) {
    const op = (
      await this.pool.query<OperationRow>('SELECT * FROM app.cash_operations WHERE id = $1', [
        operationId,
      ])
    ).rows[0];
    if (!op) throw new ApiError('NOT_FOUND', 'Not found');
    if (session.audience === 'CUSTOMER') {
      const own = await this.pool.query(
        'SELECT 1 FROM app.payment_accounts WHERE id = $1 AND user_id = $2',
        [op.customer_account_id, session.userId],
      );
      if (!own.rowCount) throw new ApiError('NOT_FOUND', 'Not found');
      return this.view(this.pool, op, session.userId, 'customer');
    }
    const { m } = await this.agents.requireMember(session.userId, op.organization_id, 'org.view');
    const scope = can(m.role, 'locations.view_all') ? null : m.locationId;
    if (scope && scope !== op.location_id) throw new ApiError('NOT_FOUND', 'Not found');
    if (op.operator_user_id !== session.userId && !can(m.role, 'tills.review')) {
      throw new ApiError('NOT_FOUND', 'Not found');
    }
    return this.view(this.pool, op, session.userId, 'agent');
  }

  // ------------------------------------------------------------------------------------------
  // Execution
  // ------------------------------------------------------------------------------------------

  private async execute(
    db: pg.PoolClient,
    userId: string,
    quoteId: string,
    proofQuoteHash: string,
    correlationId: string | null,
  ) {
    const q = await this.quoteOf(db, quoteId, userId);
    // Lock order: point, till, customer account, then the ledger balances. Every deposit of a
    // point is serialized on the point's row, so its daily total is checked against committed
    // deposits only; every deposit of an operator on its one open till.
    const { till } = await this.operatorTill(db, userId, q.till_id, true);
    if (q.expires_at.getTime() <= Date.now()) {
      throw new ApiError('QUOTE_EXPIRED', 'This quote has expired; request a new one');
    }
    if (depositQuoteHash(q) !== q.quote_hash || q.quote_hash !== proofQuoteHash) {
      throw new ApiError('QUOTE_CHANGED', 'The deposit changed; request a new quote');
    }
    const existing = await this.operationOfQuote(db, quoteId);
    if (existing) throw new ApiError('CONFLICT', 'This deposit was already made');
    const country = await orgCountry(db, till.organization_id);
    if (!(await this.rulesUnchanged(db, q, country))) {
      throw new ApiError('QUOTE_CHANGED', 'Fees or commissions changed; request a new quote');
    }
    const customer = (
      await db.query<CustomerRow>(`${CUSTOMER_SELECT} WHERE pa.id = $1 FOR SHARE OF pa`, [
        q.customer_account_id,
      ])
    ).rows[0]!;
    if (customer.status !== 'ACTIVE' || !customer.ledger_account_id) {
      throw new ApiError('BENEFICIARY_UNAVAILABLE', 'This account cannot receive a deposit');
    }
    await this.checkLimits(db, till, BigInt(q.principal_minor));

    const id = randomUUID();
    const legalEntity = (
      await db.query<{ legal_entity: string }>(
        'SELECT legal_entity FROM ledger.ledger_accounts WHERE id = $1',
        [q.float_ledger_account_id],
      )
    ).rows[0]!.legal_entity;
    const date = await businessDate(db);
    const posted = await floatCall(async () =>
      this.ledger.post(
        {
          reference: `cash-deposit:${id}`,
          legalEntity,
          currency: q.currency,
          businessDate: date,
          originOrderRef: id,
          lines: await this.postingLines(db, q, legalEntity, customer.ledger_account_id!),
        },
        db,
      ),
    );
    // The agent's commission, paid by the platform, on its own transaction (spec ch. 11).
    const commission = BigInt(q.commission_minor);
    let commissionTx: string | null = null;
    if (commission > 0n) {
      const expense = await this.ledger.systemAccount(
        {
          legalEntity,
          currency: q.currency,
          family: 'AGENT_COMMISSION_EXPENSE',
          code: 'AGENT_COMMISSION_EXPENSE:CASH_DEPOSIT',
        },
        db,
      );
      commissionTx = (
        await this.ledger.post(
          {
            reference: `agent-commission:${id}`,
            legalEntity,
            currency: q.currency,
            businessDate: date,
            originOrderRef: id,
            lines: [
              {
                accountId: expense,
                side: 'DEBIT',
                amountMinor: commission,
                businessRef: 'AGENT_COMMISSION',
              },
              {
                accountId: q.float_ledger_account_id,
                side: 'CREDIT',
                amountMinor: commission,
                businessRef: 'AGENT_COMMISSION',
              },
            ],
          },
          db,
        )
      ).transactionId;
    }
    await db.query('SAVEPOINT cash_operation');
    try {
      await db.query(
        `INSERT INTO app.cash_operations (id, kind, deposit_quote_id, organization_id, location_id,
           till_id, operator_user_id, customer_account_id, currency, principal_minor, fee_minor,
           tax_total_minor, cash_in_minor, commission_minor, status, journal_transaction_id,
           commission_transaction_id, receipt_number, completed_at)
         VALUES ($1, 'DEPOSIT', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'COMPLETED',
                 $14, $15, $16, now())`,
        [
          id,
          q.id,
          q.organization_id,
          q.location_id,
          q.till_id,
          userId,
          q.customer_account_id,
          q.currency,
          q.principal_minor,
          q.fee_minor,
          q.tax_total_minor,
          q.cash_in_minor,
          q.commission_minor,
          posted.transactionId,
          commissionTx,
          newReceiptNumber(),
        ],
      );
    } catch (err) {
      await db.query('ROLLBACK TO SAVEPOINT cash_operation');
      if (isUniqueViolation(err, 'cash_operations_deposit_quote_id_key')) {
        throw new ApiError('CONFLICT', 'This deposit was already made');
      }
      throw err;
    }
    await enqueueOutbox(db, {
      topic: 'cash_deposit.received',
      aggregateType: 'cash_operation',
      aggregateId: id,
      dedupeKey: `${id}:customer`,
      payload: { cash_operation_id: id, user_id: customer.user_id },
    });
    await this.audit.record(
      {
        actorUserId: userId,
        action: 'CASH_DEPOSIT_COMPLETED',
        objectType: 'cash_operation',
        objectId: id,
        correlationId,
        details: { organization_id: q.organization_id, location_id: q.location_id },
      },
      db,
    );
    const op = (
      await db.query<OperationRow>('SELECT * FROM app.cash_operations WHERE id = $1', [id])
    ).rows[0]!;
    return this.view(db, op, userId, 'agent');
  }

  private async postingLines(
    db: Queryable,
    q: QuoteRow,
    legalEntity: string,
    customerLedger: string,
  ): Promise<PostingLine[]> {
    // The agent keeps the cash it received: its float owes the platform the cash, which credits
    // the customer (principal), the fee revenue and the taxes.
    const lines: PostingLine[] = [
      {
        accountId: q.float_ledger_account_id,
        side: 'DEBIT',
        amountMinor: BigInt(q.cash_in_minor),
        businessRef: 'CASH_IN',
      },
      {
        accountId: customerLedger,
        side: 'CREDIT',
        amountMinor: BigInt(q.recipient_credit_minor),
        businessRef: 'DEPOSIT_PRINCIPAL',
      },
    ];
    const fee = BigInt(q.fee_minor);
    if (fee > 0n) {
      const feeAccount = await this.ledger.systemAccount(
        {
          legalEntity,
          currency: q.currency,
          family: 'FEE_REVENUE',
          code: 'FEE_REVENUE:CASH_DEPOSIT',
        },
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

  // ------------------------------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------------------------------

  /** The caller's own open till at a point serving now. `lock` takes the point, then the till. */
  private async operatorTill(
    db: Queryable,
    userId: string,
    tillId: string,
    lock: boolean,
  ): Promise<{ till: TillRow; m: Membership; profile: AgentProfile }> {
    const first = (await db.query<TillRow>('SELECT * FROM app.agent_tills WHERE id = $1', [tillId]))
      .rows[0];
    if (!first || first.operator_user_id !== userId) throw new ApiError('NOT_FOUND', 'Not found');
    const { m, profile } = await this.agents.requireMember(
      userId,
      first.organization_id,
      'cash.operate',
      db,
    );
    const point = await this.agents.point(db, m, first.location_id, lock);
    const till = lock
      ? (
          await db.query<TillRow>('SELECT * FROM app.agent_tills WHERE id = $1 FOR UPDATE', [
            tillId,
          ])
        ).rows[0]!
      : first;
    const fresh = lock
      ? ((await this.agents.profile(db, first.organization_id, true)) ?? profile)
      : profile;
    this.agents.requireServing(m, fresh, point);
    if (till.status !== 'OPEN') {
      throw new ApiError('AGENT_UNAVAILABLE', 'Open a till before serving a deposit');
    }
    return { till, m, profile: fresh };
  }

  /** Spec ch. 11: per operation, per point and day, per till, per operator and day. */
  private async checkLimits(db: Queryable, till: TillRow, principal: bigint): Promise<void> {
    const limits = AGENT_LIMITS_POLICY[till.currency];
    if (!limits) {
      throw new ApiError('PRICING_NOT_CONFIGURED', 'This operation is not available yet', {
        component: 'AGENT_LIMITS',
      });
    }
    const exceeded = (limit: string, max: bigint, used: bigint) =>
      new ApiError('LIMIT_EXCEEDED', 'This deposit exceeds an agent limit', {
        limit,
        max_minor: max.toString(),
        used_minor: used.toString(),
      });
    if (principal > limits.perOperationMinor) {
      throw exceeded('AGENT_PER_OPERATION', limits.perOperationMinor, 0n);
    }
    const { rows } = await db.query<{ point: string; till: string; operator: string }>(
      `WITH day AS (SELECT (date_trunc('day', now() AT TIME ZONE $4) AT TIME ZONE $4) AS start)
       SELECT
         (SELECT coalesce(sum(principal_minor), 0) FROM app.cash_operations, day
           WHERE location_id = $1 AND status = 'COMPLETED' AND completed_at >= day.start)::text AS point,
         (SELECT coalesce(sum(principal_minor), 0) FROM app.cash_operations
           WHERE till_id = $2 AND status = 'COMPLETED')::text AS till,
         (SELECT coalesce(sum(principal_minor), 0) FROM app.cash_operations, day
           WHERE operator_user_id = $3 AND status = 'COMPLETED' AND completed_at >= day.start)::text AS operator`,
      [till.location_id, till.id, till.operator_user_id, PAYMENTS_POLICY.timeZone],
    );
    const used = rows[0]!;
    const check = (limit: string, max: bigint, u: string) => {
      if (BigInt(u) + principal > max) throw exceeded(limit, max, BigInt(u));
    };
    check('AGENT_POINT_DAILY', limits.pointDailyMinor, used.point);
    check('AGENT_TILL', limits.tillMinor, used.till);
    check('AGENT_OPERATOR_DAILY', limits.operatorDailyMinor, used.operator);
  }

  private async commissionRule(db: Queryable, country: string, currency: string) {
    const { rows } = await db.query<CommissionRule>(
      `SELECT id, fixed_minor::text, rate_bp, cap_minor::text, rounding, placeholder
         FROM app.agent_commission_rules
        WHERE operation_type = 'CASH_DEPOSIT' AND country = $1 AND currency = $2
          AND approved_by IS NOT NULL
          AND effective_from <= now() AND (effective_to IS NULL OR effective_to > now())
          AND ($3 OR NOT placeholder)`,
      [country, currency, this.config.appEnv !== 'production'],
    );
    if (rows.length !== 1) {
      throw new ApiError('PRICING_NOT_CONFIGURED', 'This operation is not available yet', {
        component: 'COMMISSION',
      });
    }
    return rows[0]!;
  }

  private async rulesUnchanged(db: Queryable, q: QuoteRow, country: string) {
    try {
      const rules = await this.pricing.resolve(
        {
          operationType: 'CASH_DEPOSIT',
          country,
          currency: q.currency,
          principalMinor: BigInt(q.principal_minor),
        },
        db,
      );
      const commission = await this.commissionRule(db, country, q.currency);
      const now = rules.taxes.map((t) => t.id).sort();
      const then = q.taxes.map((t) => t.tax_rule_id).sort();
      return (
        rules.fee.id === q.fee_rule_id &&
        commission.id === q.commission_rule_id &&
        now.length === then.length &&
        now.every((id, i) => id === then[i])
      );
    } catch (err) {
      if (err instanceof ApiError && err.code === 'PRICING_NOT_CONFIGURED') return false;
      throw err;
    }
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
      // Deposits are confirmed from the agent app only.
      expectedOrigin: [...this.config.webauthn.agentOrigins],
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

  private async quoteOf(db: Queryable, quoteId: string, userId: string): Promise<QuoteRow> {
    const { rows } = await db.query<QuoteRow>(
      'SELECT * FROM app.cash_deposit_quotes WHERE id = $1 AND operator_user_id = $2',
      [quoteId, userId],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return rows[0];
  }

  private async operationOfQuote(db: Queryable, quoteId: string) {
    const { rows } = await db.query<{ id: string }>(
      'SELECT id FROM app.cash_operations WHERE deposit_quote_id = $1',
      [quoteId],
    );
    return rows[0]?.id;
  }

  private async customerByNumber(db: Queryable, raw: string) {
    const { rows } = await db.query<CustomerRow>(
      `${CUSTOMER_SELECT} WHERE pa.account_number = $1`,
      [raw],
    );
    return rows[0];
  }

  private async view(
    db: Queryable,
    op: OperationRow,
    userId: string,
    audience: 'agent' | 'customer',
  ) {
    const point = (
      await db.query<{ name: string; agent_name: string }>(
        `SELECT l.name, coalesce(o.trade_name, o.legal_name) AS agent_name
           FROM app.merchant_locations l JOIN app.organizations o ON o.id = l.organization_id
          WHERE l.id = $1`,
        [op.location_id],
      )
    ).rows[0]!;
    const base = {
      cash_operation_id: op.id,
      kind: op.kind,
      status: op.status,
      receipt_number: op.receipt_number,
      agent: {
        agent_point_id: op.location_id,
        agent_name: point.agent_name,
        point_name: point.name,
      },
      currency: op.currency,
      principal_minor: op.principal_minor,
      fee_minor: op.fee_minor,
      tax_total_minor: op.tax_total_minor,
      cash_in_minor: op.cash_in_minor,
      completed_at: op.completed_at?.toISOString() ?? null,
      created_at: op.created_at.toISOString(),
      simulation: true,
    };
    if (audience === 'customer') return base;
    const customer = (
      await db.query<CustomerRow>(`${CUSTOMER_SELECT} WHERE pa.id = $1`, [op.customer_account_id])
    ).rows[0]!;
    return {
      ...base,
      till_id: op.till_id,
      recipient: recipientView(customer),
      commission_minor: op.commission_minor,
      operated_by_me: op.operator_user_id === userId,
    };
  }
}

const CUSTOMER_SELECT = `
  SELECT pa.id, pa.user_id, pa.status, pa.currency, pa.ledger_account_id, pa.account_number,
         pp.given_name, pp.family_name
    FROM app.payment_accounts pa JOIN app.person_profiles pp ON pp.user_id = pa.user_id`;

async function orgCountry(db: Queryable, orgId: string): Promise<string> {
  const { rows } = await db.query<{ country: string }>(
    'SELECT country FROM app.organizations WHERE id = $1',
    [orgId],
  );
  return rows[0]!.country;
}

function commissionOf(rule: CommissionRule, principal: bigint): bigint {
  let c = BigInt(rule.fixed_minor) + applyRate(principal, rule.rate_bp, rule.rounding);
  if (rule.cap_minor !== null && c > BigInt(rule.cap_minor)) c = BigInt(rule.cap_minor);
  return c;
}

/** Fingerprint of everything the operator agrees to; any change means a new quote. */
function depositQuoteHash(q: QuoteRow): string {
  return sha256Hex(
    stableStringify({
      v: 1,
      kind: 'CASH_DEPOSIT',
      quote_id: q.id,
      organization_id: q.organization_id,
      agent_point_id: q.location_id,
      till_id: q.till_id,
      operator_user_id: q.operator_user_id,
      float_ledger_account_id: q.float_ledger_account_id,
      customer_account_id: q.customer_account_id,
      currency: q.currency,
      principal_minor: q.principal_minor,
      fee_minor: q.fee_minor,
      fee_rule_id: q.fee_rule_id,
      taxes: q.taxes.map((t) => ({
        tax_rule_id: t.tax_rule_id,
        tax_code: t.tax_code,
        version: t.version,
        amount_minor: t.amount_minor,
      })),
      tax_total_minor: q.tax_total_minor,
      cash_in_minor: q.cash_in_minor,
      recipient_credit_minor: q.recipient_credit_minor,
      commission_rule_id: q.commission_rule_id,
      commission_minor: q.commission_minor,
      expires_at: q.expires_at,
    }),
  );
}

function recipientView(c: CustomerRow) {
  return {
    display_name: displayName(c.given_name, c.family_name),
    account_number_masked: maskAccountNumber(c.account_number),
  };
}

function noFloat(): ApiError {
  // TC-C01: no credit without the agent's electronic float.
  return new ApiError('INSUFFICIENT_FUNDS', "The agent's float cannot cover this deposit", {
    reason: 'AGENT_FLOAT',
  });
}

function authorizationRequired(): ApiError {
  return new ApiError('AUTHORIZATION_REQUIRED', 'Confirm this deposit again with your PIN');
}

async function floatCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof LedgerError && err.code === 'INSUFFICIENT_FUNDS') throw noFloat();
    if (err instanceof LedgerError && err.code === 'ACCOUNT_RESTRICTED') {
      throw new ApiError('AGENT_UNAVAILABLE', 'This agent cannot serve operations now');
    }
    throw err;
  }
}
