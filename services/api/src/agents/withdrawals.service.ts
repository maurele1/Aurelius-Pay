import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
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
import { can } from '../organizations/roles.js';
import { AuthorizationService, businessDate } from '../payments/authorization.service.js';
import { evaluateRisk } from '../payments/risk.js';
import { limitsFor, PAYMENTS_POLICY } from '../payments/payments.policy.js';
import { price } from '../payments/pricing.js';
import { PricingService } from '../payments/pricing.service.js';
import { enqueueOutbox, type StoredTax, taxesView } from '../payments/views.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import { agentLimitsFor, WITHDRAWALS_POLICY } from './agents.policy.js';
import { AgentsService } from './agents.service.js';
import {
  type CashProofRow,
  checkAgentLimits,
  commissionOf,
  commissionRule,
  CUSTOMER_SELECT,
  type CustomerRow,
  customerOrigins,
  floatCall,
  newReference,
  orgCountry,
  recipientView,
  verifyCashAssertion,
} from './cash-common.js';
import { expectedCash, type TillRow } from './tills.service.js';

interface QuoteRow {
  id: string;
  user_id: string;
  customer_account_id: string;
  organization_id: string;
  location_id: string;
  float_ledger_account_id: string;
  currency: string;
  principal_minor: string;
  fee_minor: string;
  tax_total_minor: string;
  total_debit_minor: string;
  cash_out_minor: string;
  fee_rule_id: string;
  taxes: StoredTax[];
  commission_rule_id: string;
  commission_minor: string;
  placeholder_pricing: boolean;
  quote_hash: string;
  expires_at: Date;
  created_at: Date;
}

export type WithdrawalStatus =
  | 'FUNDS_RESERVED'
  | 'ACCEPTED'
  | 'DELIVERY_IN_PROGRESS'
  | 'DELIVERY_DECLARED'
  | 'COMPLETED'
  | 'DISPUTED'
  | 'EXPIRED'
  | 'CANCELLED';

export interface WithdrawalRow {
  id: string;
  kind: 'WITHDRAWAL';
  withdrawal_quote_id: string;
  organization_id: string;
  location_id: string;
  till_id: string | null;
  operator_user_id: string | null;
  customer_account_id: string;
  currency: string;
  principal_minor: string;
  fee_minor: string;
  tax_total_minor: string;
  total_debit_minor: string;
  cash_out_minor: string;
  commission_minor: string;
  status: WithdrawalStatus;
  status_reason: string | null;
  hold_id: string;
  code_hash: string;
  code_expires_at: Date;
  code_attempts: number;
  journal_transaction_id: string | null;
  commission_transaction_id: string | null;
  receipt_number: string;
  accepted_at: Date | null;
  delivery_started_at: Date | null;
  delivery_declared_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
}

/** A committed refusal: what was recorded stays, then the error is returned. */
type Outcome<T> = { ok: T } | { error: ApiError };

const DIGITS = '0123456789';
const newWithdrawalCode = () =>
  Array.from({ length: WITHDRAWALS_POLICY.codeDigits }, () => DIGITS[randomInt(10)]).join('');
/** Bound to its operation: the same digits never open another withdrawal. */
const codeHash = (operationId: string, code: string) =>
  sha256Hex(`aurelius-withdrawal-code-v1|${operationId}|${code}`);

/**
 * Cash withdrawals at an agent (spec ch. 11 "Retrait d'espèces", ch. 15 example C; ADR-0009).
 *
 * 1. The customer gets a quote for one agent point, confirms it with the PIN and the passkey of the
 *    customer app; the total is reserved on the account (a ledger hold) and a single-use withdrawal
 *    code is shown once. The code is bound to that point, that amount and a short validity; it is
 *    not the PIN, and only its hash is stored.
 * 2. The operator finds the request at its point, enters the code at its own open till (accept),
 *    starts the delivery, hands the cash over and declares it. Only then is the hold captured: the
 *    customer is debited and the agent float credited, once (TC-C04 financial), the fee, taxes and
 *    the commission on their own lines.
 * 3. Before acceptance, expiry or cancellation releases the reservation. After the delivery started,
 *    nothing returns the money by itself: a doubt opens a case (CASH_DELIVERY_UNCERTAIN).
 */
@Injectable()
export class WithdrawalsService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly agents: AgentsService,
    private readonly pins: PinService,
    private readonly pricing: PricingService,
    private readonly ledger: LedgerService,
    private readonly payments: AuthorizationService,
    private readonly audit: AuditService,
  ) {}

  // ------------------------------------------------------------------------------------------
  // Customer: quote, PIN, reservation, cancellation
  // ------------------------------------------------------------------------------------------

  /** POST /cash-withdrawal-quotes */
  async createQuote(
    userId: string,
    input: { accountId: string; pointId: string; amountMinor: bigint },
  ) {
    return inTransaction(this.pool, async (db) => {
      await db.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('withdrawal-quote:' || $1, 0))",
        [userId],
      );
      const recent = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM app.cash_withdrawal_quotes
          WHERE user_id = $1 AND created_at > now() - interval '1 hour'`,
        [userId],
      );
      if (recent.rows[0]!.n >= WITHDRAWALS_POLICY.quotesPerHour) {
        throw new ApiError('RATE_LIMITED', 'Too many withdrawal quotes; try again later');
      }
      const account = (
        await db.query<CustomerRow>(`${CUSTOMER_SELECT} WHERE pa.id = $1 AND pa.user_id = $2`, [
          input.accountId,
          userId,
        ])
      ).rows[0];
      if (!account) throw new ApiError('NOT_FOUND', 'Not found');
      if (account.status !== 'ACTIVE' || !account.ledger_account_id) {
        throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot withdraw cash');
      }
      const point = await this.servingPoint(db, input.pointId);
      if (point.currency !== account.currency) {
        throw new ApiError('AGENT_UNAVAILABLE', 'This agent point cannot serve this account', {
          reason: 'CURRENCY',
        });
      }
      const country = await orgCountry(db, point.organization_id);
      const rules = await this.pricing.resolve(
        {
          operationType: 'CASH_WITHDRAWAL',
          country,
          currency: account.currency,
          principalMinor: input.amountMinor,
        },
        db,
      );
      const rule = await commissionRule(
        db,
        this.config,
        'CASH_WITHDRAWAL',
        country,
        account.currency,
      );
      const b = price(input.amountMinor, rules.fee, rules.taxes);
      const commission = commissionOf(rule, b.principalMinor);
      this.checkPerOperation(
        { agent: country, account: account.country },
        account.currency,
        b.principalMinor,
        b.totalDebitMinor,
      );
      const balance = await this.ledger.getBalance(account.ledger_account_id, db);
      if (balance.availableMinor < b.totalDebitMinor) throw insufficient(b.totalDebitMinor);

      const storedTaxes: StoredTax[] = b.taxes.map((t) => ({
        tax_rule_id: t.taxRuleId,
        tax_code: t.taxCode,
        version: t.version,
        collector: t.collector,
        base: t.base,
        amount_minor: t.amountMinor.toString(),
      }));
      const placeholder =
        rules.fee.placeholder || rules.taxes.some((t) => t.placeholder) || rule.placeholder;
      const row: QuoteRow = {
        id: randomUUID(),
        user_id: userId,
        customer_account_id: account.id,
        organization_id: point.organization_id,
        location_id: input.pointId,
        float_ledger_account_id: point.float_ledger_account_id,
        currency: account.currency,
        principal_minor: b.principalMinor.toString(),
        fee_minor: b.feeMinor.toString(),
        tax_total_minor: b.taxTotalMinor.toString(),
        total_debit_minor: b.totalDebitMinor.toString(),
        cash_out_minor: b.principalMinor.toString(),
        fee_rule_id: rules.fee.id,
        taxes: storedTaxes,
        commission_rule_id: rule.id,
        commission_minor: commission.toString(),
        placeholder_pricing: placeholder,
        quote_hash: '',
        expires_at: new Date(Date.now() + WITHDRAWALS_POLICY.quoteTtlSeconds * 1000),
        created_at: new Date(),
      };
      row.quote_hash = withdrawalQuoteHash(row);
      await db.query(
        `INSERT INTO app.cash_withdrawal_quotes (id, user_id, customer_account_id, organization_id,
           location_id, float_ledger_account_id, currency, principal_minor, fee_minor,
           tax_total_minor, total_debit_minor, cash_out_minor, fee_rule_id, taxes,
           commission_rule_id, commission_minor, placeholder_pricing, quote_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
        [
          row.id,
          row.user_id,
          row.customer_account_id,
          row.organization_id,
          row.location_id,
          row.float_ledger_account_id,
          row.currency,
          row.principal_minor,
          row.fee_minor,
          row.tax_total_minor,
          row.total_debit_minor,
          row.cash_out_minor,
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
        cash_withdrawal_quote_id: row.id,
        account_id: account.id,
        agent: {
          agent_point_id: input.pointId,
          agent_name: point.agent_name,
          point_name: point.name,
        },
        currency: row.currency,
        /** Cash the customer receives at the point. */
        cash_out_minor: row.cash_out_minor,
        principal_minor: row.principal_minor,
        fee_minor: row.fee_minor,
        fee_rule_version: `${rules.fee.ruleCode}@${rules.fee.version}`,
        taxes: taxesView(storedTaxes),
        tax_total_minor: row.tax_total_minor,
        /** Debited from the account once the cash is handed over; reserved until then. */
        total_debit_minor: row.total_debit_minor,
        /** A debit: the customer's own PIN, in the customer app, never given to the agent. */
        customer_pin_required: true,
        quote_hash: row.quote_hash,
        expires_at: row.expires_at.toISOString(),
        simulation: placeholder,
      };
    });
  }

  /** POST /cash-withdrawal-quotes/{id}/pin-verifications: the customer's PIN, for this quote. */
  async verifyPin(
    session: SessionPrincipal,
    quoteId: string,
    pin: string,
    correlationId: string | null,
  ) {
    const q = await this.quoteOf(this.pool, quoteId, session.userId);
    if (q.expires_at.getTime() <= Date.now()) {
      throw new ApiError('QUOTE_EXPIRED', 'This quote has expired; request a new one');
    }
    if (await this.operationOfQuote(this.pool, quoteId)) {
      throw new ApiError('CONFLICT', 'This withdrawal was already confirmed');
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
      .update(`aurelius-cash-withdrawal-v1|${quoteId}|${q.quote_hash}|${nonce}`, 'utf8')
      .digest();
    const options = await generateAuthenticationOptions({
      rpID: this.config.webauthn.rpId,
      challenge: new Uint8Array(challenge),
      userVerification: 'required',
      allowCredentials: [{ id: cred.rows[0].credential_id }],
    });
    const inserted = await this.pool.query<{ id: string; expires_at: Date }>(
      `INSERT INTO app.cash_proofs (withdrawal_quote_id, user_id, session_id, credential_id,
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
      action: 'CASH_WITHDRAWAL_PIN_VERIFIED',
      objectType: 'cash_withdrawal_quote',
      objectId: quoteId,
      correlationId,
    });
    return {
      cash_withdrawal_quote_id: quoteId,
      quote_hash: q.quote_hash,
      challenge_id: inserted.rows[0]!.id,
      pin_verification_token: token.token,
      expires_at: inserted.rows[0]!.expires_at.toISOString(),
      options,
    };
  }

  /**
   * POST /cash-operations (kind WITHDRAWAL): burns the proofs, then in one transaction re-checks
   * the quote, the point, risk and limits, reserves the total and issues the withdrawal code.
   * Returns the code separately: it is shown once and never stored (nor replayed).
   */
  async reserve(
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
    const burnt = await this.pool.query<CashProofRow>(
      `UPDATE app.cash_proofs SET consumed_at = now()
        WHERE id = $1 AND user_id = $2 AND session_id = $3 AND consumed_at IS NULL
        RETURNING id, deposit_quote_id, withdrawal_quote_id, credential_id, quote_hash,
                  pin_token_hash, pin_version, challenge, expires_at > now() AS live`,
      [input.challengeId, session.userId, session.sessionId],
    );
    const proof = burnt.rows[0];
    if (
      !proof ||
      !proof.live ||
      proof.withdrawal_quote_id !== input.quoteId ||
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
    // Confirmed from the customer app only: never from the agent's device.
    await verifyCashAssertion(
      this.pool,
      this.config,
      proof,
      input.deviceAssertion,
      customerOrigins(this.config),
      authorizationRequired,
    );
    return inTransaction(this.pool, (db) =>
      this.executeReserve(db, session, input.quoteId, proof.quote_hash, correlationId),
    );
  }

  private async executeReserve(
    db: pg.PoolClient,
    session: SessionPrincipal,
    quoteId: string,
    proofQuoteHash: string,
    correlationId: string | null,
  ) {
    const q = await this.quoteOf(db, quoteId, session.userId);
    if (q.expires_at.getTime() <= Date.now()) {
      throw new ApiError('QUOTE_EXPIRED', 'This quote has expired; request a new one');
    }
    if (withdrawalQuoteHash(q) !== q.quote_hash || q.quote_hash !== proofQuoteHash) {
      throw new ApiError('QUOTE_CHANGED', 'The withdrawal changed; request a new quote');
    }
    if (await this.operationOfQuote(db, quoteId)) {
      throw new ApiError('CONFLICT', 'This withdrawal was already confirmed');
    }
    // Lock order: the customer's account, then the ledger balances (the hold).
    const payer = (
      await db.query<{
        id: string;
        user_id: string | null;
        status: string;
        country: string;
        ledger_account_id: string | null;
      }>(
        `SELECT id, user_id, status, country, ledger_account_id FROM app.payment_accounts
          WHERE id = $1 AND user_id = $2 FOR SHARE`,
        [q.customer_account_id, session.userId],
      )
    ).rows[0]!;
    if (payer.status !== 'ACTIVE' || !payer.ledger_account_id) {
      throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot withdraw cash');
    }
    // Before any money is reserved, the point must still serve (spec ch. 18 AGENT_UNAVAILABLE).
    await this.servingPoint(db, q.location_id);
    const country = await orgCountry(db, q.organization_id);
    if (!(await this.rulesUnchanged(db, q, country))) {
      throw new ApiError('QUOTE_CHANGED', 'Fees or commissions changed; request a new quote');
    }
    const total = BigInt(q.total_debit_minor);

    // The same risk policy as payments (spec ch. 16). A withdrawal cannot wait for a review.
    const signals = {
      ...(await this.payments.signals(db, session, payer, q.location_id, total)),
      firstPaymentToPayee: false,
    };
    const decision = evaluateRisk(signals);
    if (decision.outcome === 'DENY' || decision.outcome === 'REVIEW') {
      throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot withdraw cash now');
    }
    if (decision.outcome === 'STEP_UP') {
      throw new ApiError(
        'ADDITIONAL_VERIFICATION_REQUIRED',
        'Sign in again with your passkey, then confirm this withdrawal',
        { required: 'RECENT_PASSKEY_LOGIN' },
      );
    }
    await this.payments.consumeLimits(db, payer.id, q.currency, total);

    const id = randomUUID();
    const hold = await this.ledger
      .hold(
        {
          reference: `cash-withdrawal:${id}:reserve`,
          accountId: payer.ledger_account_id,
          amountMinor: total,
          orderRef: id,
          reason: 'CASH_WITHDRAWAL',
        },
        db,
      )
      .catch((err: unknown) => {
        if (err instanceof LedgerError && err.code === 'INSUFFICIENT_FUNDS')
          throw insufficient(total);
        if (err instanceof LedgerError && err.code === 'ACCOUNT_RESTRICTED') {
          throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot withdraw cash');
        }
        throw err;
      });
    const code = newWithdrawalCode();
    await db.query('SAVEPOINT cash_withdrawal');
    try {
      await db.query(
        `INSERT INTO app.cash_operations (id, kind, withdrawal_quote_id, organization_id,
           location_id, customer_account_id, currency, principal_minor, fee_minor, tax_total_minor,
           total_debit_minor, cash_in_minor, cash_out_minor, commission_minor, status, hold_id,
           code_hash, code_expires_at, receipt_number)
         VALUES ($1, 'WITHDRAWAL', $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, $11, $12,
                 'FUNDS_RESERVED', $13, $14, now() + make_interval(secs => $15), $16)`,
        [
          id,
          q.id,
          q.organization_id,
          q.location_id,
          q.customer_account_id,
          q.currency,
          q.principal_minor,
          q.fee_minor,
          q.tax_total_minor,
          q.total_debit_minor,
          q.cash_out_minor,
          q.commission_minor,
          hold.holdId,
          codeHash(id, code),
          WITHDRAWALS_POLICY.codeTtlSeconds,
          newReference('WD'),
        ],
      );
    } catch (err) {
      await db.query('ROLLBACK TO SAVEPOINT cash_withdrawal');
      if (isUniqueViolation(err, 'cash_operations_withdrawal_quote_id_key')) {
        throw new ApiError('CONFLICT', 'This withdrawal was already confirmed');
      }
      throw err;
    }
    // The states of spec ch. 11, in order: created, authorized by the customer, funds reserved.
    for (const [from, to, reason] of [
      [null, 'CREATED', 'QUOTE_ACCEPTED'],
      ['CREATED', 'AUTHORIZED', 'CUSTOMER_AUTHORIZED'],
      ['AUTHORIZED', 'FUNDS_RESERVED', 'FUNDS_RESERVED'],
    ] as const) {
      await this.event(db, id, from, to, reason, session.userId);
    }
    await enqueueOutbox(db, {
      topic: 'cash_withdrawal.reserved',
      aggregateType: 'cash_operation',
      aggregateId: id,
      dedupeKey: `${id}:reserved`,
      payload: { cash_operation_id: id, user_id: session.userId },
    });
    await this.audit.record(
      {
        actorUserId: session.userId,
        action: 'CASH_WITHDRAWAL_RESERVED',
        objectType: 'cash_operation',
        objectId: id,
        correlationId,
        details: { location_id: q.location_id },
      },
      db,
    );
    const op = (await this.row(db, id))!;
    return { view: await this.view(db, op, session.userId, 'customer'), code };
  }

  /** POST /cash-operations/{id}/cancel: only before the delivery started. */
  async cancel(session: SessionPrincipal, operationId: string, correlationId: string | null) {
    return inTransaction(this.pool, async (db) => {
      const op = await this.ownRow(db, operationId, session.userId, true);
      if (op.status === 'CANCELLED') return this.view(db, op, session.userId, 'customer');
      if (op.status === 'FUNDS_RESERVED' && op.code_expires_at.getTime() <= Date.now()) {
        // Already over: the funds are released either way.
        await this.release(db, op, 'EXPIRED', 'CODE_EXPIRED', null);
        return this.view(db, (await this.row(db, op.id))!, session.userId, 'customer');
      }
      if (op.status === 'EXPIRED') return this.view(db, op, session.userId, 'customer');
      if (op.status !== 'FUNDS_RESERVED' && op.status !== 'ACCEPTED') {
        throw await this.notEngageable(db, op);
      }
      await this.release(db, op, 'CANCELLED', 'CUSTOMER_CANCELLED', session.userId);
      await this.audit.record(
        {
          actorUserId: session.userId,
          action: 'CASH_WITHDRAWAL_CANCELLED',
          objectType: 'cash_operation',
          objectId: op.id,
          correlationId,
        },
        db,
      );
      return this.view(db, (await this.row(db, op.id))!, session.userId, 'customer');
    });
  }

  // ------------------------------------------------------------------------------------------
  // Agent: pending requests, accept, delivery
  // ------------------------------------------------------------------------------------------

  /** GET /agent-points/{id}/withdrawals: requests waiting at this point (spec ch. 11 step 5). */
  async pendingAtPoint(userId: string, pointId: string) {
    const orgId = (
      await this.pool.query<{ organization_id: string }>(
        'SELECT organization_id FROM app.agent_points WHERE location_id = $1',
        [pointId],
      )
    ).rows[0]?.organization_id;
    if (!orgId) throw new ApiError('NOT_FOUND', 'Not found');
    const { m, profile } = await this.agents.requireMember(userId, orgId, 'cash.operate');
    const point = await this.agents.point(this.pool, m, pointId);
    this.agents.requireServing(m, profile, point);
    await this.pool.query('SELECT app.expire_cash_withdrawals(NULL)');
    const { rows } = await this.pool.query<WithdrawalRow>(
      `SELECT * FROM app.cash_operations
        WHERE location_id = $1 AND kind = 'WITHDRAWAL' AND status = 'FUNDS_RESERVED'
          AND code_expires_at > now()
        ORDER BY created_at LIMIT 100`,
      [pointId],
    );
    const items = [];
    for (const op of rows) items.push(await this.view(this.pool, op, userId, 'agent'));
    return { withdrawals: items };
  }

  /**
   * POST /cash-operations/{id}/accept: the operator enters the customer's code at its own open
   * till of this point. A wrong code is counted (5 at most per withdrawal, then it is cancelled and
   * the funds released); the till must hold the cash, otherwise nothing is engaged (TC-C02).
   */
  async accept(
    userId: string,
    operationId: string,
    input: { tillId: string; code: string },
    correlationId: string | null,
  ) {
    const outcome = await inTransaction(this.pool, async (db): Promise<Outcome<unknown>> => {
      const first = await this.row(db, operationId);
      if (!first) throw new ApiError('NOT_FOUND', 'Not found');
      const { m, profile } = await this.agents.requireMember(
        userId,
        first.organization_id,
        'cash.operate',
        db,
      );
      // Lock order as for deposits: point, till, then the operation and the ledger.
      const point = await this.agents.point(db, m, first.location_id, true);
      const till = (
        await db.query<TillRow>('SELECT * FROM app.agent_tills WHERE id = $1 FOR UPDATE', [
          input.tillId,
        ])
      ).rows[0];
      // A code presented at another point or another agent is refused (TC-C03).
      if (!till || till.operator_user_id !== userId || till.location_id !== first.location_id) {
        throw new ApiError('NOT_FOUND', 'Not found');
      }
      const fresh = (await this.agents.profile(db, first.organization_id, true)) ?? profile;
      this.agents.requireServing(m, fresh, point);
      if (till.status !== 'OPEN') {
        throw new ApiError('AGENT_UNAVAILABLE', 'Open a till before serving a withdrawal');
      }
      const op = (await this.row(db, operationId, true))!;
      if (op.status === 'ACCEPTED' && op.operator_user_id === userId && op.till_id === till.id) {
        return { ok: await this.view(db, op, userId, 'agent') };
      }
      if (op.status !== 'FUNDS_RESERVED') {
        if (op.status === 'EXPIRED') {
          throw new ApiError('QUOTE_EXPIRED', 'This withdrawal has expired');
        }
        throw await this.notEngageable(db, op);
      }
      const failures = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM app.withdrawal_code_attempts
          WHERE operator_user_id = $1 AND NOT succeeded AND at > now() - interval '1 hour'`,
        [userId],
      );
      if (failures.rows[0]!.n >= WITHDRAWALS_POLICY.operatorCodeFailuresPerHour) {
        throw new ApiError('RATE_LIMITED', 'Too many wrong withdrawal codes; try again later');
      }
      if (op.code_expires_at.getTime() <= Date.now()) {
        await this.release(db, op, 'EXPIRED', 'CODE_EXPIRED', null);
        return { error: new ApiError('QUOTE_EXPIRED', 'This withdrawal has expired') };
      }
      if (!safeEqual(op.code_hash, codeHash(op.id, input.code))) {
        const attempts = op.code_attempts + 1;
        await db.query(
          'INSERT INTO app.withdrawal_code_attempts (operation_id, operator_user_id, succeeded) VALUES ($1, $2, false)',
          [op.id, userId],
        );
        await db.query(
          'UPDATE app.cash_operations SET code_attempts = $2, updated_at = now() WHERE id = $1',
          [op.id, attempts],
        );
        const left = WITHDRAWALS_POLICY.codeAttempts - attempts;
        if (left <= 0) {
          await this.release(
            db,
            { ...op, code_attempts: attempts },
            'CANCELLED',
            'CODE_ATTEMPTS',
            null,
          );
        }
        return {
          error: new ApiError('VALIDATION_FAILED', 'This withdrawal code is not valid', {
            fields: ['withdrawal_code'],
            reason: 'WITHDRAWAL_CODE_INVALID',
            attempts_left: Math.max(left, 0),
          }),
        };
      }
      // The till must hold the cash: what it holds, less what it already promised.
      const promised = await db.query<{ v: string }>(
        `SELECT coalesce(sum(cash_out_minor), 0)::text AS v FROM app.cash_operations
          WHERE till_id = $1 AND kind = 'WITHDRAWAL' AND status = 'ACCEPTED'`,
        [till.id],
      );
      const available = (await expectedCash(db, till.id)) - BigInt(promised.rows[0]!.v);
      if (available < BigInt(op.cash_out_minor)) {
        // Not engaged: the customer can cancel and go to another point (TC-C02).
        throw new ApiError('AGENT_UNAVAILABLE', 'This till does not hold enough cash', {
          reason: 'AGENT_CASH',
        });
      }
      await checkAgentLimits(db, till, BigInt(op.principal_minor));
      await db.query(
        'INSERT INTO app.withdrawal_code_attempts (operation_id, operator_user_id, succeeded) VALUES ($1, $2, true)',
        [op.id, userId],
      );
      await db.query(
        `UPDATE app.cash_operations
            SET status = 'ACCEPTED', status_reason = 'AGENT_ACCEPTED', till_id = $2,
                operator_user_id = $3, accepted_at = now(), updated_at = now()
          WHERE id = $1`,
        [op.id, till.id, userId],
      );
      await this.event(db, op.id, 'FUNDS_RESERVED', 'ACCEPTED', 'AGENT_ACCEPTED', userId);
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'CASH_WITHDRAWAL_ACCEPTED',
          objectType: 'cash_operation',
          objectId: op.id,
          correlationId,
        },
        db,
      );
      return { ok: await this.view(db, (await this.row(db, op.id))!, userId, 'agent') };
    });
    if ('error' in outcome) throw outcome.error;
    return outcome.ok;
  }

  /** POST /cash-operations/{id}/delivery-start: the server's go to hand the cash over. */
  async startDelivery(userId: string, operationId: string, correlationId: string | null) {
    return inTransaction(this.pool, async (db) => {
      const op = await this.operatorRow(db, userId, operationId);
      if (op.status === 'DELIVERY_IN_PROGRESS') return this.view(db, op, userId, 'agent');
      if (op.status !== 'ACCEPTED') throw await this.notEngageable(db, op);
      await db.query(
        `UPDATE app.cash_operations
            SET status = 'DELIVERY_IN_PROGRESS', status_reason = 'DELIVERY_STARTED',
                delivery_started_at = now(), updated_at = now()
          WHERE id = $1`,
        [op.id],
      );
      await this.event(db, op.id, 'ACCEPTED', 'DELIVERY_IN_PROGRESS', 'DELIVERY_STARTED', userId);
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'CASH_DELIVERY_STARTED',
          objectType: 'cash_operation',
          objectId: op.id,
          correlationId,
        },
        db,
      );
      return this.view(db, (await this.row(db, op.id))!, userId, 'agent');
    });
  }

  /**
   * POST /cash-operations/{id}/delivery-confirm: the operator declares the cash handed over (kept
   * on its own), then the hold is captured. A resent confirmation replays the completed operation:
   * the float is never credited twice (spec ch. 15, example C).
   */
  async confirmDelivery(userId: string, operationId: string, correlationId: string | null) {
    await inTransaction(this.pool, async (db) => {
      const op = await this.operatorRow(db, userId, operationId);
      if (op.status === 'DELIVERY_DECLARED' || op.status === 'COMPLETED') return;
      if (op.status !== 'DELIVERY_IN_PROGRESS') throw await this.notEngageable(db, op);
      await db.query(
        `UPDATE app.cash_operations
            SET status = 'DELIVERY_DECLARED', status_reason = 'DELIVERY_DECLARED',
                delivery_declared_at = now(), updated_at = now()
          WHERE id = $1`,
        [op.id],
      );
      await this.event(
        db,
        op.id,
        'DELIVERY_IN_PROGRESS',
        'DELIVERY_DECLARED',
        'DELIVERY_DECLARED',
        userId,
      );
    });
    return inTransaction(this.pool, (db) => this.finalize(db, userId, operationId, correlationId));
  }

  private async finalize(
    db: pg.PoolClient,
    userId: string,
    operationId: string,
    correlationId: string | null,
  ) {
    const op = await this.operatorRow(db, userId, operationId);
    if (op.status === 'COMPLETED') return this.view(db, op, userId, 'agent');
    if (op.status !== 'DELIVERY_DECLARED') throw await this.notEngageable(db, op);
    const q = (
      await db.query<QuoteRow>('SELECT * FROM app.cash_withdrawal_quotes WHERE id = $1', [
        op.withdrawal_quote_id,
      ])
    ).rows[0]!;
    const customer = (
      await db.query<CustomerRow>(`${CUSTOMER_SELECT} WHERE pa.id = $1`, [op.customer_account_id])
    ).rows[0]!;
    const legalEntity = (
      await db.query<{ legal_entity: string }>(
        'SELECT legal_entity FROM ledger.ledger_accounts WHERE id = $1',
        [q.float_ledger_account_id],
      )
    ).rows[0]!.legal_entity;
    const date = await businessDate(db);
    const posted = await this.ledger.captureHold(
      {
        holdId: op.hold_id,
        reference: `cash-withdrawal:${op.id}`,
        businessDate: date,
        lines: await this.postingLines(db, q, legalEntity, customer.ledger_account_id!),
      },
      db,
    );
    const commission = BigInt(op.commission_minor);
    let commissionTx: string | null = null;
    if (commission > 0n) {
      const expense = await this.ledger.systemAccount(
        {
          legalEntity,
          currency: op.currency,
          family: 'AGENT_COMMISSION_EXPENSE',
          code: 'AGENT_COMMISSION_EXPENSE:CASH_WITHDRAWAL',
        },
        db,
      );
      commissionTx = (
        await floatCall(() =>
          this.ledger.post(
            {
              reference: `agent-commission:${op.id}`,
              legalEntity,
              currency: op.currency,
              businessDate: date,
              originOrderRef: op.id,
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
          ),
        )
      ).transactionId;
    }
    await db.query(
      `UPDATE app.cash_operations
          SET status = 'COMPLETED', status_reason = 'POSTED', journal_transaction_id = $2,
              commission_transaction_id = $3, completed_at = now(), updated_at = now()
        WHERE id = $1`,
      [op.id, posted.transactionId, commissionTx],
    );
    await this.event(db, op.id, 'DELIVERY_DECLARED', 'COMPLETED', 'POSTED', userId);
    await enqueueOutbox(db, {
      topic: 'cash_withdrawal.completed',
      aggregateType: 'cash_operation',
      aggregateId: op.id,
      dedupeKey: `${op.id}:customer`,
      payload: { cash_operation_id: op.id, user_id: customer.user_id },
    });
    await this.audit.record(
      {
        actorUserId: userId,
        action: 'CASH_WITHDRAWAL_COMPLETED',
        objectType: 'cash_operation',
        objectId: op.id,
        correlationId,
        details: { organization_id: op.organization_id, location_id: op.location_id },
      },
      db,
    );
    return this.view(db, (await this.row(db, op.id))!, userId, 'agent');
  }

  /** Example C: debit the customer (total), credit the float (cash out), the fee and the taxes. */
  private async postingLines(
    db: Queryable,
    q: QuoteRow,
    legalEntity: string,
    customerLedger: string,
  ): Promise<PostingLine[]> {
    const lines: PostingLine[] = [
      {
        accountId: customerLedger,
        side: 'DEBIT',
        amountMinor: BigInt(q.total_debit_minor),
        businessRef: 'TOTAL_DEBIT',
      },
      {
        accountId: q.float_ledger_account_id,
        side: 'CREDIT',
        amountMinor: BigInt(q.cash_out_minor),
        businessRef: 'CASH_OUT',
      },
    ];
    const fee = BigInt(q.fee_minor);
    if (fee > 0n) {
      const feeAccount = await this.ledger.systemAccount(
        {
          legalEntity,
          currency: q.currency,
          family: 'FEE_REVENUE',
          code: 'FEE_REVENUE:CASH_WITHDRAWAL',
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
  // Reading
  // ------------------------------------------------------------------------------------------

  async kindOf(operationId: string): Promise<'DEPOSIT' | 'WITHDRAWAL' | undefined> {
    const { rows } = await this.pool.query<{ kind: 'DEPOSIT' | 'WITHDRAWAL' }>(
      'SELECT kind FROM app.cash_operations WHERE id = $1',
      [operationId],
    );
    return rows[0]?.kind;
  }

  /** GET /cash-operations/{id} for a withdrawal: the customer's own, or the agent's at its point. */
  async get(session: SessionPrincipal, operationId: string) {
    if (session.audience === 'CUSTOMER') {
      await this.pool.query('SELECT app.expire_cash_withdrawals($1)', [session.userId]);
      const op = await this.ownRow(this.pool, operationId, session.userId, false);
      return this.view(this.pool, op, session.userId, 'customer');
    }
    const op = await this.row(this.pool, operationId);
    if (!op) throw new ApiError('NOT_FOUND', 'Not found');
    const { m } = await this.agents.requireMember(
      session.userId,
      op.organization_id,
      'cash.operate',
    );
    const scope = can(m.role, 'locations.view_all') ? null : m.locationId;
    if (scope && scope !== op.location_id) throw new ApiError('NOT_FOUND', 'Not found');
    if (
      op.operator_user_id !== null &&
      op.operator_user_id !== session.userId &&
      !can(m.role, 'tills.review')
    ) {
      throw new ApiError('NOT_FOUND', 'Not found');
    }
    return this.view(this.pool, op, session.userId, 'agent');
  }

  async view(db: Queryable, op: WithdrawalRow, userId: string, audience: 'agent' | 'customer') {
    const point = (
      await db.query<{ name: string; agent_name: string }>(
        `SELECT l.name, coalesce(o.trade_name, o.legal_name) AS agent_name
           FROM app.merchant_locations l JOIN app.organizations o ON o.id = l.organization_id
          WHERE l.id = $1`,
        [op.location_id],
      )
    ).rows[0]!;
    const dispute = (
      await db.query<{ id: string; reference: string }>(
        `SELECT id, reference FROM app.disputes WHERE cash_operation_id = $1
          ORDER BY created_at DESC LIMIT 1`,
        [op.id],
      )
    ).rows[0];
    const base = {
      cash_operation_id: op.id,
      kind: op.kind,
      status: op.status,
      status_reason: op.status_reason,
      receipt_number: op.receipt_number,
      agent: {
        agent_point_id: op.location_id,
        agent_name: point.agent_name,
        point_name: point.name,
      },
      currency: op.currency,
      principal_minor: op.principal_minor,
      cash_out_minor: op.cash_out_minor,
      fee_minor: op.fee_minor,
      tax_total_minor: op.tax_total_minor,
      code_expires_at: op.code_expires_at.toISOString(),
      accepted_at: op.accepted_at?.toISOString() ?? null,
      delivery_started_at: op.delivery_started_at?.toISOString() ?? null,
      delivery_declared_at: op.delivery_declared_at?.toISOString() ?? null,
      completed_at: op.completed_at?.toISOString() ?? null,
      created_at: op.created_at.toISOString(),
      simulation: true,
    };
    if (audience === 'customer') {
      return {
        ...base,
        total_debit_minor: op.total_debit_minor,
        /** Reserved on the account, not yet debited. */
        funds_reserved: !['COMPLETED', 'EXPIRED', 'CANCELLED'].includes(op.status),
        dispute: dispute ? { dispute_id: dispute.id, reference: dispute.reference } : null,
      };
    }
    const customer = (
      await db.query<CustomerRow>(`${CUSTOMER_SELECT} WHERE pa.id = $1`, [op.customer_account_id])
    ).rows[0]!;
    return {
      ...base,
      till_id: op.till_id,
      customer: recipientView(customer),
      commission_minor: op.commission_minor,
      code_attempts_left: Math.max(WITHDRAWALS_POLICY.codeAttempts - op.code_attempts, 0),
      operated_by_me: op.operator_user_id === userId,
      // An operator only sees a case it opened (a customer's case is independent of the agent).
      dispute_reference:
        dispute && op.operator_user_id === userId && op.status === 'DISPUTED'
          ? dispute.reference
          : null,
    };
  }

  // ------------------------------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------------------------------

  private async servingPoint(db: Queryable, pointId: string) {
    const { rows } = await db.query<{
      organization_id: string;
      name: string;
      agent_name: string;
      float_ledger_account_id: string;
      currency: string;
      serving: boolean;
      open_tills: number;
    }>(
      `SELECT pt.organization_id, l.name, coalesce(o.trade_name, o.legal_name) AS agent_name,
              p.float_ledger_account_id, a.currency,
              (pt.status = 'ACTIVE' AND l.status = 'ACTIVE' AND p.status = 'ACTIVE'
                 AND o.status = 'ACTIVE') AS serving,
              (SELECT count(*)::int FROM app.agent_tills t
                WHERE t.location_id = pt.location_id AND t.status = 'OPEN') AS open_tills
         FROM app.agent_points pt
         JOIN app.merchant_locations l ON l.id = pt.location_id
         JOIN app.organizations o ON o.id = pt.organization_id
         JOIN app.agent_profiles p ON p.organization_id = pt.organization_id
         JOIN ledger.ledger_accounts a ON a.id = p.float_ledger_account_id
        WHERE pt.location_id = $1`,
      [pointId],
    );
    const p = rows[0];
    if (!p) throw new ApiError('NOT_FOUND', 'Not found');
    if (!p.serving) {
      throw new ApiError('AGENT_UNAVAILABLE', 'This agent point cannot serve operations now', {
        reason: 'POINT_NOT_SERVING',
      });
    }
    if (p.open_tills === 0) {
      throw new ApiError('AGENT_UNAVAILABLE', 'This agent point has no open till now', {
        reason: 'NO_OPEN_TILL',
      });
    }
    return p;
  }

  private checkPerOperation(
    countries: { agent: string; account: string },
    currency: string,
    principal: bigint,
    total: bigint,
  ) {
    const agent = agentLimitsFor(countries.agent, currency)?.perOperationMinor;
    const account = limitsFor(countries.account, currency);
    if (agent === undefined || !account) {
      throw new ApiError('PRICING_NOT_CONFIGURED', 'This operation is not available yet', {
        component: 'LIMITS',
      });
    }
    if (principal > agent) {
      throw new ApiError('LIMIT_EXCEEDED', 'This withdrawal exceeds an agent limit', {
        limit: 'AGENT_PER_OPERATION',
        max_minor: agent.toString(),
      });
    }
    if (total > account.perOperationMinor) {
      throw new ApiError('LIMIT_EXCEEDED', 'This withdrawal exceeds a limit of your account', {
        limit: 'PER_OPERATION',
        max_minor: account.perOperationMinor.toString(),
      });
    }
  }

  private async rulesUnchanged(db: Queryable, q: QuoteRow, country: string) {
    try {
      const rules = await this.pricing.resolve(
        {
          operationType: 'CASH_WITHDRAWAL',
          country,
          currency: q.currency,
          principalMinor: BigInt(q.principal_minor),
        },
        db,
      );
      const commission = await commissionRule(
        db,
        this.config,
        'CASH_WITHDRAWAL',
        country,
        q.currency,
      );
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

  /** Releases the reservation and ends the withdrawal (only before the delivery started). */
  private async release(
    db: Queryable,
    op: WithdrawalRow,
    to: 'EXPIRED' | 'CANCELLED',
    reason: string,
    actor: string | null,
  ) {
    await this.ledger.releaseHold(op.hold_id, db);
    await db.query(
      'UPDATE app.cash_operations SET status = $2, status_reason = $3, updated_at = now() WHERE id = $1',
      [op.id, to, reason],
    );
    await this.event(db, op.id, op.status, to, reason, actor);
    const customer = (
      await db.query<{ user_id: string }>(
        'SELECT user_id FROM app.payment_accounts WHERE id = $1',
        [op.customer_account_id],
      )
    ).rows[0]!;
    await enqueueOutbox(db, {
      topic: to === 'EXPIRED' ? 'cash_withdrawal.expired' : 'cash_withdrawal.cancelled',
      aggregateType: 'cash_operation',
      aggregateId: op.id,
      dedupeKey: `${op.id}:${to === 'EXPIRED' ? 'expired' : 'cancelled'}`,
      payload: { cash_operation_id: op.id, user_id: customer.user_id },
    });
  }

  /** The refusal for an operation that cannot move: a doubtful delivery is never redone. */
  private async notEngageable(db: Queryable, op: WithdrawalRow): Promise<ApiError> {
    if (
      op.status === 'DELIVERY_IN_PROGRESS' ||
      op.status === 'DELIVERY_DECLARED' ||
      op.status === 'DISPUTED'
    ) {
      const d = (
        await db.query<{ reference: string }>(
          `SELECT reference FROM app.disputes WHERE cash_operation_id = $1
            ORDER BY created_at DESC LIMIT 1`,
          [op.id],
        )
      ).rows[0];
      return new ApiError(
        'CASH_DELIVERY_UNCERTAIN',
        'The cash may have been handed over: no new delivery and no automatic refund',
        { status: op.status, ...(d ? { dispute_reference: d.reference } : {}) },
      );
    }
    return new ApiError('CONFLICT', 'This withdrawal cannot do this now', { status: op.status });
  }

  private async event(
    db: Queryable,
    operationId: string,
    from: string | null,
    to: string,
    reason: string,
    actor: string | null,
  ) {
    await db.query(
      `INSERT INTO app.cash_operation_events (operation_id, from_status, to_status, reason, actor_user_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [operationId, from, to, reason, actor],
    );
  }

  private async row(db: Queryable, id: string, lock = false): Promise<WithdrawalRow | undefined> {
    const { rows } = await db.query<WithdrawalRow>(
      `SELECT * FROM app.cash_operations WHERE id = $1 AND kind = 'WITHDRAWAL'${lock ? ' FOR UPDATE' : ''}`,
      [id],
    );
    return rows[0];
  }

  private async ownRow(db: Queryable, id: string, userId: string, lock: boolean) {
    const { rows } = await db.query<WithdrawalRow>(
      `SELECT c.* FROM app.cash_operations c
         JOIN app.payment_accounts pa ON pa.id = c.customer_account_id
        WHERE c.id = $1 AND c.kind = 'WITHDRAWAL' AND pa.user_id = $2${lock ? ' FOR UPDATE OF c' : ''}`,
      [id, userId],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return rows[0];
  }

  /** The operation, locked, for the operator who accepted it, still serving. */
  private async operatorRow(db: Queryable, userId: string, operationId: string) {
    const first = await this.row(db, operationId);
    if (!first || first.operator_user_id !== userId) throw new ApiError('NOT_FOUND', 'Not found');
    const { m, profile } = await this.agents.requireMember(
      userId,
      first.organization_id,
      'cash.operate',
      db,
    );
    const point = await this.agents.point(db, m, first.location_id);
    this.agents.requireServing(m, profile, point);
    return (await this.row(db, operationId, true))!;
  }

  private async quoteOf(db: Queryable, quoteId: string, userId: string): Promise<QuoteRow> {
    const { rows } = await db.query<QuoteRow>(
      'SELECT * FROM app.cash_withdrawal_quotes WHERE id = $1 AND user_id = $2',
      [quoteId, userId],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return rows[0];
  }

  private async operationOfQuote(db: Queryable, quoteId: string) {
    const { rows } = await db.query<{ id: string }>(
      'SELECT id FROM app.cash_operations WHERE withdrawal_quote_id = $1',
      [quoteId],
    );
    return rows[0]?.id;
  }
}

/** Fingerprint of everything the customer agrees to; any change means a new quote. */
function withdrawalQuoteHash(q: QuoteRow): string {
  return sha256Hex(
    stableStringify({
      v: 1,
      kind: 'CASH_WITHDRAWAL',
      quote_id: q.id,
      user_id: q.user_id,
      customer_account_id: q.customer_account_id,
      organization_id: q.organization_id,
      agent_point_id: q.location_id,
      float_ledger_account_id: q.float_ledger_account_id,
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
      total_debit_minor: q.total_debit_minor,
      cash_out_minor: q.cash_out_minor,
      commission_rule_id: q.commission_rule_id,
      commission_minor: q.commission_minor,
      expires_at: q.expires_at,
    }),
  );
}

function insufficient(total: bigint): ApiError {
  return new ApiError(
    'INSUFFICIENT_FUNDS',
    'Insufficient funds for this withdrawal, fees and taxes included',
    { total_debit_minor: total.toString() },
  );
}

function authorizationRequired(): ApiError {
  return new ApiError('AUTHORIZATION_REQUIRED', 'Confirm this withdrawal again with your PIN');
}
