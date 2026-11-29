import { createHash, randomBytes } from 'node:crypto';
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
import { type Membership, OrganizationsService } from '../organizations/organizations.service.js';
import { can } from '../organizations/roles.js';
import { businessDate } from '../payments/authorization.service.js';
import { displayName } from '../payments/beneficiaries.service.js';
import { PAYMENTS_POLICY } from '../payments/payments.policy.js';
import { price } from '../payments/pricing.js';
import { PricingService } from '../payments/pricing.service.js';
import { quoteHash } from '../payments/quote-hash.js';
import { enqueueOutbox, type StoredTax, taxesView } from '../payments/views.js';
import { APP_CONFIG, PG_POOL } from '../tokens.js';
import { csvRow, parsePayrollCsv, PAYROLL_TEMPLATE } from './payroll-csv.js';
import { PAYROLL_POLICY } from './payroll.policy.js';

type VersionStatus = 'DRAFT' | 'VALIDATED' | 'APPROVED' | 'SUPERSEDED';
type ItemStatus = 'PENDING' | 'SKIPPED' | 'PAID' | 'FAILED';
export type ItemError =
  | 'DUPLICATE_REFERENCE'
  | 'ACCOUNT_UNKNOWN'
  | 'BENEFICIARY_INACTIVE'
  | 'BENEFICIARY_NOT_PERSON'
  | 'CURRENCY_MISMATCH'
  | 'REFERENCE_ALREADY_PAID'
  | 'PRICING_NOT_CONFIGURED';

interface BatchRow {
  id: string;
  organization_id: string;
  payment_account_id: string;
  period: string;
  currency: string;
  label: string | null;
  created_by: string;
  current_version: number;
  created_at: Date;
}

interface VersionRow {
  id: string;
  batch_id: string;
  organization_id: string;
  version_no: number;
  prepared_by: string;
  source_sha256: string;
  line_count: number;
  status: VersionStatus;
  validated_at: Date | null;
  error_count: number | null;
  payable_count: number | null;
  total_net_minor: string | null;
  total_debit_minor: string | null;
  content_hash: string | null;
  approved_by: string | null;
  approved_at: Date | null;
  payable_until: Date | null;
  superseded_at: Date | null;
  created_at: Date;
}

interface ItemRow {
  id: string;
  version_id: string;
  batch_id: string;
  organization_id: string;
  payer_account_id: string;
  period: string;
  currency: string;
  line_no: number;
  line_reference: string;
  account_number: string;
  net_minor: string;
  adjustment_reason: string | null;
  payee_account_id: string | null;
  errors: ItemError[];
  fee_minor: string | null;
  tax_total_minor: string | null;
  total_debit_minor: string | null;
  fee_rule_id: string | null;
  taxes: StoredTax[] | null;
  placeholder_pricing: boolean | null;
  status: ItemStatus;
  status_reason: string | null;
  journal_transaction_id: string | null;
  paid_by: string | null;
  paid_at: Date | null;
}

interface ProofRow {
  id: string;
  item_id: string;
  credential_id: string;
  item_hash: string;
  pin_token_hash: string;
  pin_version: number;
  challenge: string;
  live: boolean;
}

interface PayeeRow {
  id: string;
  user_id: string | null;
  status: string;
  currency: string;
  ledger_account_id: string | null;
  given_name: string | null;
  family_name: string | null;
}

/**
 * Payroll (spec ch. 8 "Salaires", ch. 17, 18; ADR-0011; Marc's decisions of the Phase 7 plan).
 *
 *  1. A preparer creates a batch (employer, period) and uploads a file: one upload = one version.
 *     A new upload supersedes the previous version and its approval (TC-D07).
 *  2. The check marks every line: account found and active, a person, same currency, no duplicate
 *     reference, reference not already paid (an identical paid line is SKIPPED), price of the line.
 *  3. An approver who did not prepare the version approves its content hash; from then on the
 *     database refuses any change to its lines.
 *  4. Each line is a payment order of its own: the approver's PIN and the passkey of their portal
 *     session, bound to the line's hash (DEC-03 default: one PIN per order, never kept). The
 *     employer pays the net, the fee and the tax; the employee receives the exact net (TC-D12).
 *  5. A reference of an employer and period is paid at most once (unique index, TC-D06).
 */
@Injectable()
export class PayrollService {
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

  /** POST /payroll-batches */
  async createBatch(
    userId: string,
    input: { orgId: string; period: string; label?: string | undefined },
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      const m = await this.orgs.require(userId, input.orgId, 'payroll.prepare', db);
      this.orgs.requireActive(m);
      const account = (
        await db.query<{ id: string; currency: string; status: string }>(
          'SELECT id, currency, status FROM app.payment_accounts WHERE organization_id = $1',
          [input.orgId],
        )
      ).rows[0];
      if (account?.status !== 'ACTIVE') {
        throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot send payments');
      }
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO app.payroll_batches (organization_id, payment_account_id, period, currency,
           label, created_by)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [input.orgId, account.id, input.period, account.currency, input.label ?? null, userId],
      );
      const id = rows[0]!.id;
      await event(db, { batchId: id, name: 'BATCH_CREATED', actorUserId: userId, correlationId });
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'PAYROLL_BATCH_CREATED',
          objectType: 'payroll_batch',
          objectId: id,
          correlationId,
        },
        db,
      );
      return this.view(db, id, userId, m);
    });
  }

  /** POST /payroll-batches/{id}/versions: a new file, which supersedes the live version. */
  async uploadVersion(userId: string, batchId: string, csv: string, correlationId: string | null) {
    return inTransaction(this.pool, async (db) => {
      const batch = await this.batch(db, batchId, true);
      const m = await this.orgs.require(userId, batch.organization_id, 'payroll.prepare', db);
      this.orgs.requireActive(m);
      const parsed = parsePayrollCsv(csv, batch.currency);
      if (!parsed.ok) {
        throw new ApiError('VALIDATION_FAILED', 'The payroll file has errors', {
          fields: ['file'],
          file_error: parsed.fileError ?? null,
          error_line_count: parsed.lineErrors.length,
          lines: parsed.lineErrors.slice(0, PAYROLL_POLICY.maxListedErrors),
          max_lines: PAYROLL_POLICY.maxLines,
          max_bytes: PAYROLL_POLICY.maxFileBytes,
        });
      }
      const live = await this.liveVersion(db, batchId, true);
      if (live) {
        await db.query(
          `UPDATE app.payroll_batch_versions
              SET status = 'SUPERSEDED', superseded_at = now(), updated_at = now() WHERE id = $1`,
          [live.id],
        );
        await event(db, {
          batchId,
          versionId: live.id,
          name: 'VERSION_SUPERSEDED',
          actorUserId: userId,
          correlationId,
        });
      }
      const versionNo = batch.current_version + 1;
      const version = (
        await db.query<{ id: string }>(
          `INSERT INTO app.payroll_batch_versions (batch_id, organization_id, version_no,
             prepared_by, source_sha256, line_count, status)
           VALUES ($1, $2, $3, $4, $5, $6, 'DRAFT') RETURNING id`,
          [batchId, batch.organization_id, versionNo, userId, sha256Hex(csv), parsed.lines.length],
        )
      ).rows[0]!;
      for (const line of parsed.lines) {
        await db.query(
          `INSERT INTO app.payroll_items (version_id, batch_id, organization_id, payer_account_id,
             period, currency, line_no, line_reference, account_number, net_minor, adjustment_reason)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            version.id,
            batchId,
            batch.organization_id,
            batch.payment_account_id,
            batch.period,
            batch.currency,
            line.lineNo,
            line.reference,
            line.accountNumber,
            line.amountMinor.toString(),
            line.reason,
          ],
        );
      }
      await db.query(
        'UPDATE app.payroll_batches SET current_version = $2, updated_at = now() WHERE id = $1',
        [batchId, versionNo],
      );
      await event(db, {
        batchId,
        versionId: version.id,
        name: 'VERSION_UPLOADED',
        actorUserId: userId,
        correlationId,
      });
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'PAYROLL_VERSION_UPLOADED',
          objectType: 'payroll_batch',
          objectId: batchId,
          correlationId,
          details: { version_no: versionNo, line_count: parsed.lines.length },
        },
        db,
      );
      return this.view(db, batchId, userId, m);
    });
  }

  /**
   * POST /payroll-batches/{id}/validate: checks every line of the live version and prices it.
   * Errors are shown before anything is paid (spec ch. 8); a version with errors stays DRAFT.
   */
  async validate(userId: string, batchId: string, correlationId: string | null) {
    return inTransaction(this.pool, async (db) => {
      const batch = await this.batch(db, batchId, true);
      const m = await this.orgs.require(userId, batch.organization_id, 'payroll.view', db);
      if (!can(m.role, 'payroll.prepare') && !can(m.role, 'payroll.approve')) {
        throw new ApiError('PERMISSION_DENIED', 'Permission denied');
      }
      this.orgs.requireActive(m);
      const version = await this.liveVersion(db, batchId, true);
      if (!version) throw new ApiError('CONFLICT', 'Upload a payroll file first');
      if (version.status !== 'DRAFT' && version.status !== 'VALIDATED') {
        throw new ApiError('CONFLICT', 'This version is already approved', {
          status: version.status,
        });
      }
      const country = (
        await db.query<{ country: string }>(
          'SELECT country FROM app.payment_accounts WHERE id = $1',
          [batch.payment_account_id],
        )
      ).rows[0]!.country;
      const items = await this.items(db, version.id);
      const counts = new Map<string, number>();
      for (const it of items)
        counts.set(it.line_reference, (counts.get(it.line_reference) ?? 0) + 1);

      let errorCount = 0;
      let payable = 0;
      let totalNet = 0n;
      let totalDebit = 0n;
      for (const it of items) {
        const errors: ItemError[] = [];
        if (counts.get(it.line_reference)! > 1) errors.push('DUPLICATE_REFERENCE');
        const payee = (
          await db.query<{
            id: string;
            user_id: string | null;
            status: string;
            currency: string;
          }>(
            `SELECT id, user_id, status, currency FROM app.payment_accounts
              WHERE account_number = $1`,
            [it.account_number],
          )
        ).rows[0];
        if (!payee) errors.push('ACCOUNT_UNKNOWN');
        else if (!payee.user_id) errors.push('BENEFICIARY_NOT_PERSON');
        else if (payee.status !== 'ACTIVE') errors.push('BENEFICIARY_INACTIVE');
        else if (payee.currency !== batch.currency) errors.push('CURRENCY_MISMATCH');

        // A reference already paid for this employer and period: the identical line is skipped,
        // anything else is an error (a regularization uses its own reference).
        let status: ItemStatus = 'PENDING';
        const paid = (
          await db.query<{ payee_account_id: string; net_minor: string }>(
            `SELECT payee_account_id, net_minor FROM app.payroll_items
              WHERE organization_id = $1 AND period = $2 AND line_reference = $3 AND status = 'PAID'`,
            [batch.organization_id, batch.period, it.line_reference],
          )
        ).rows[0];
        if (paid) {
          if (payee && paid.payee_account_id === payee.id && paid.net_minor === it.net_minor) {
            status = 'SKIPPED';
          } else {
            errors.push('REFERENCE_ALREADY_PAID');
          }
        }

        let pricing: {
          fee: bigint;
          tax: bigint;
          total: bigint;
          ruleId: string;
          taxes: StoredTax[];
          placeholder: boolean;
        } | null = null;
        if (errors.length === 0) {
          try {
            const rules = await this.pricing.resolve(
              {
                operationType: 'PAYROLL',
                country,
                currency: batch.currency,
                principalMinor: BigInt(it.net_minor),
              },
              db,
            );
            const b = price(BigInt(it.net_minor), rules.fee, rules.taxes);
            pricing = {
              fee: b.feeMinor,
              tax: b.taxTotalMinor,
              total: b.totalDebitMinor,
              ruleId: rules.fee.id,
              taxes: b.taxes.map((t) => ({
                tax_rule_id: t.taxRuleId,
                tax_code: t.taxCode,
                version: t.version,
                collector: t.collector,
                base: t.base,
                amount_minor: t.amountMinor.toString(),
              })),
              placeholder: rules.fee.placeholder || rules.taxes.some((t) => t.placeholder),
            };
          } catch (err) {
            if (!(err instanceof ApiError && err.code === 'PRICING_NOT_CONFIGURED')) throw err;
            errors.push('PRICING_NOT_CONFIGURED');
          }
        }
        if (errors.length) {
          errorCount++;
          status = 'PENDING';
        } else if (status === 'PENDING') {
          payable++;
          totalNet += BigInt(it.net_minor);
          totalDebit += pricing!.total;
        }
        await db.query(
          `UPDATE app.payroll_items
              SET payee_account_id = $2, errors = $3, fee_minor = $4, tax_total_minor = $5,
                  total_debit_minor = $6, fee_rule_id = $7, taxes = $8, placeholder_pricing = $9,
                  status = $10, updated_at = now()
            WHERE id = $1`,
          [
            it.id,
            pricing ? payee!.id : (payee?.id ?? null),
            errors,
            pricing?.fee.toString() ?? null,
            pricing?.tax.toString() ?? null,
            pricing?.total.toString() ?? null,
            pricing?.ruleId ?? null,
            pricing ? JSON.stringify(pricing.taxes) : null,
            pricing?.placeholder ?? null,
            status,
          ],
        );
      }
      await db.query(
        `UPDATE app.payroll_batch_versions
            SET status = $2, validated_at = now(), error_count = $3, payable_count = $4,
                total_net_minor = $5, total_debit_minor = $6, updated_at = now()
          WHERE id = $1`,
        [
          version.id,
          errorCount === 0 ? 'VALIDATED' : 'DRAFT',
          errorCount,
          payable,
          totalNet.toString(),
          totalDebit.toString(),
        ],
      );
      await event(db, {
        batchId,
        versionId: version.id,
        name: errorCount === 0 ? 'VERSION_VALIDATED' : 'VERSION_HAS_ERRORS',
        actorUserId: userId,
        correlationId,
      });
      return this.view(db, batchId, userId, m);
    });
  }

  /**
   * POST /payroll-batches/{id}/approve: the approver agrees to the content hash they were shown.
   * The preparer of the version never approves it (spec ch. 4, 8; also refused by the database).
   */
  async approve(
    userId: string,
    batchId: string,
    input: { versionNo: number; contentHash: string },
    correlationId: string | null,
  ) {
    return inTransaction(this.pool, async (db) => {
      const batch = await this.batch(db, batchId, true);
      const m = await this.orgs.require(userId, batch.organization_id, 'payroll.approve', db);
      this.orgs.requireActive(m);
      const version = await this.liveVersion(db, batchId, true);
      if (!version || version.version_no !== input.versionNo) {
        throw new ApiError('QUOTE_CHANGED', 'A newer version of this batch exists', {
          current_version: version?.version_no ?? null,
        });
      }
      if (version.prepared_by === userId) {
        throw new ApiError('PERMISSION_DENIED', 'Another member must approve this payroll', {
          reason: 'SECOND_APPROVER_REQUIRED',
        });
      }
      if (version.status !== 'VALIDATED') {
        throw new ApiError('CONFLICT', 'Only a checked version without errors can be approved', {
          status: version.status,
        });
      }
      const hash = contentHash(batch, version, await this.items(db, version.id));
      if (hash !== input.contentHash) {
        throw new ApiError('QUOTE_CHANGED', 'The payroll changed; check it again');
      }
      await db.query(
        `UPDATE app.payroll_batch_versions
            SET status = 'APPROVED', content_hash = $2, approved_by = $3, approved_at = now(),
                payable_until = now() + make_interval(days => $4), updated_at = now()
          WHERE id = $1`,
        [version.id, hash, userId, PAYROLL_POLICY.payableDays],
      );
      await event(db, {
        batchId,
        versionId: version.id,
        name: 'VERSION_APPROVED',
        actorUserId: userId,
        correlationId,
        reference: hash,
      });
      await this.audit.record(
        {
          actorUserId: userId,
          action: 'PAYROLL_VERSION_APPROVED',
          objectType: 'payroll_batch',
          objectId: batchId,
          correlationId,
          details: { version_no: version.version_no },
        },
        db,
      );
      return this.view(db, batchId, userId, m);
    });
  }

  // ------------------------------------------------------------------------------------------
  // Reading (payroll roles only: managers and cashiers never see a salary, TC-D11)
  // ------------------------------------------------------------------------------------------

  async get(userId: string, batchId: string) {
    const batch = await this.batch(this.pool, batchId);
    const m = await this.orgs.require(userId, batch.organization_id, 'payroll.view');
    return this.view(this.pool, batchId, userId, m);
  }

  async list(userId: string, orgId: string, limit: number) {
    const m = await this.orgs.require(userId, orgId, 'payroll.view');
    const { rows } = await this.pool.query<{ id: string }>(
      `SELECT id FROM app.payroll_batches WHERE organization_id = $1
        ORDER BY created_at DESC, id DESC LIMIT $2`,
      [orgId, limit],
    );
    const batches = [];
    for (const r of rows) batches.push(await this.view(this.pool, r.id, userId, m));
    return { payroll_batches: batches };
  }

  /** GET /payroll-batches/{id}/items: the lines of the live version (or of `version`). */
  async listItems(
    userId: string,
    batchId: string,
    filter: { versionNo?: number | undefined; status?: ItemStatus | undefined },
  ) {
    const batch = await this.batch(this.pool, batchId);
    const m = await this.orgs.require(userId, batch.organization_id, 'payroll.view');
    const version = await this.versionOf(this.pool, batchId, filter.versionNo);
    if (!version) return { version_no: null, items: [] };
    const items = (await this.items(this.pool, version.id)).filter(
      (i) => !filter.status || i.status === filter.status,
    );
    const payees = await this.payees(
      this.pool,
      items.map((i) => i.payee_account_id),
    );
    return {
      version_no: version.version_no,
      version_status: version.status,
      items: items.map((i) => itemView(i, version, payees, canPay(m, version, userId))),
    };
  }

  /** GET /payroll-batches/{id}/export: results as CSV, cells neutralized against formulas. */
  async export(userId: string, batchId: string, versionNo: number | undefined) {
    const batch = await this.batch(this.pool, batchId);
    await this.orgs.require(userId, batch.organization_id, 'payroll.view');
    const version = await this.versionOf(this.pool, batchId, versionNo);
    const rows = [
      csvRow([
        'ligne',
        'reference_ligne',
        'numero_aurelius',
        'titulaire',
        'montant',
        'devise',
        'frais',
        'taxes',
        'total_debite',
        'statut',
        'motif_statut',
        'erreurs',
        'paye_le',
      ]),
    ];
    if (version) {
      const items = await this.items(this.pool, version.id);
      const payees = await this.payees(
        this.pool,
        items.map((i) => i.payee_account_id),
      );
      for (const i of items) {
        const p = i.payee_account_id ? payees.get(i.payee_account_id) : undefined;
        rows.push(
          csvRow([
            String(i.line_no),
            i.line_reference,
            i.account_number,
            p?.given_name ? displayName(p.given_name, p.family_name!) : null,
            i.net_minor,
            i.currency,
            i.fee_minor,
            i.tax_total_minor,
            i.total_debit_minor,
            i.status,
            i.status_reason,
            i.errors.join(' '),
            i.paid_at?.toISOString() ?? null,
          ]),
        );
      }
    }
    return {
      filename: `paie-${batch.period}-v${version?.version_no ?? 0}.csv`,
      body: `${rows.join('\r\n')}\r\n`,
    };
  }

  template() {
    return PAYROLL_TEMPLATE;
  }

  // ------------------------------------------------------------------------------------------
  // Paying a line: the approver's PIN, then the passkey of the approver's portal session
  // ------------------------------------------------------------------------------------------

  async verifyPin(
    session: SessionPrincipal,
    itemId: string,
    pin: string,
    correlationId: string | null,
  ) {
    const item = await this.item(this.pool, itemId);
    const m = await this.orgs.require(session.userId, item.organization_id, 'payroll.view');
    const version = (await this.versionById(this.pool, item.version_id))!;
    // Rights and state first: a refused payer spends no PIN attempt.
    checkPayer(m, version, session.userId);
    payable(version, item);

    const pinVersion = await this.pins.verify(session.userId, pin, correlationId);
    const cred = await this.pool.query<{ credential_id: string }>(
      'SELECT credential_id FROM app.device_credentials WHERE id = $1 AND revoked_at IS NULL',
      [session.credentialId],
    );
    if (!cred.rows[0]) throw new ApiError('AUTHENTICATION_REQUIRED', 'Authentication required');

    const hash = itemHash(item, version);
    const token = newToken('pvt');
    const nonce = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256')
      .update(`aurelius-payroll-v1|${itemId}|${hash}|${nonce}`, 'utf8')
      .digest();
    const options = await generateAuthenticationOptions({
      rpID: this.config.webauthn.rpId,
      challenge: new Uint8Array(challenge),
      userVerification: 'required',
      allowCredentials: [{ id: cred.rows[0].credential_id }],
    });
    const inserted = await this.pool.query<{ id: string; expires_at: Date }>(
      `INSERT INTO app.payroll_proofs (item_id, user_id, session_id, credential_id, item_hash,
         pin_token_hash, pin_version, challenge, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(secs => $9))
       RETURNING id, expires_at`,
      [
        itemId,
        session.userId,
        session.sessionId,
        session.credentialId,
        hash,
        token.hash,
        pinVersion,
        options.challenge,
        PAYMENTS_POLICY.proofTtlSeconds,
      ],
    );
    await this.audit.record({
      actorUserId: session.userId,
      action: 'PAYROLL_PIN_VERIFIED',
      objectType: 'payroll_item',
      objectId: itemId,
      correlationId,
    });
    return {
      payroll_item_id: itemId,
      item_hash: hash,
      challenge_id: inserted.rows[0]!.id,
      pin_verification_token: token.token,
      expires_at: inserted.rows[0]!.expires_at.toISOString(),
      options,
    };
  }

  async authorize(
    session: SessionPrincipal,
    itemId: string,
    input: {
      itemHash: string;
      challengeId: string;
      pinVerificationToken: string;
      deviceAssertion: AuthenticationResponseJSON;
    },
    correlationId: string | null,
  ) {
    // 1. Burn the proof first: one attempt per proof, success or not.
    const burnt = await this.pool.query<ProofRow>(
      `UPDATE app.payroll_proofs SET consumed_at = now()
        WHERE id = $1 AND user_id = $2 AND session_id = $3 AND consumed_at IS NULL
        RETURNING id, item_id, credential_id, item_hash, pin_token_hash, pin_version, challenge,
                  expires_at > now() AS live`,
      [input.challengeId, session.userId, session.sessionId],
    );
    const proof = burnt.rows[0];
    if (
      !proof ||
      !proof.live ||
      proof.item_id !== itemId ||
      !safeEqual(proof.pin_token_hash, hashToken(input.pinVerificationToken)) ||
      proof.item_hash !== input.itemHash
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
    // 2. The passkey of this portal session signs the challenge bound to this line.
    await this.verifyDeviceAssertion(proof, input.deviceAssertion);

    // 3. Re-check everything and post, in one transaction.
    const outcome = await inTransaction(this.pool, (db) =>
      this.execute(db, session.userId, itemId, proof.item_hash, correlationId),
    ).catch((err: unknown) => {
      // TC-D06: the same reference paid meanwhile from another version or another request.
      if (isUniqueViolation(err, 'payroll_items_paid_once_idx')) {
        throw new ApiError('CONFLICT', 'This line is already paid', { reason: 'ALREADY_PAID' });
      }
      throw err;
    });
    if ('error' in outcome) throw outcome.error;
    return outcome.view;
  }

  private async execute(
    db: pg.PoolClient,
    userId: string,
    itemId: string,
    proofHash: string,
    correlationId: string | null,
  ): Promise<{ view: unknown } | { error: ApiError }> {
    // Lock order: version (shared, so a new upload waits), then the line.
    const versionId = (await this.item(db, itemId)).version_id;
    const version = (
      await db.query<VersionRow & { expired: boolean }>(
        `SELECT *, payable_until <= now() AS expired FROM app.payroll_batch_versions
          WHERE id = $1 FOR SHARE`,
        [versionId],
      )
    ).rows[0]!;
    const item = (
      await db.query<ItemRow>('SELECT * FROM app.payroll_items WHERE id = $1 FOR UPDATE', [itemId])
    ).rows[0]!;
    // The payer's rights now, not when the PIN was checked (a revoked member cannot pay).
    const m = await this.orgs.require(userId, item.organization_id, 'payroll.view', db);
    checkPayer(m, version, userId);
    this.orgs.requireActive(m);
    payable(version, item);
    if (version.expired) {
      return { error: new ApiError('QUOTE_EXPIRED', 'This version can no longer be paid') };
    }
    if (itemHash(item, version) !== proofHash) {
      throw new ApiError('QUOTE_CHANGED', 'The line changed; check the batch again');
    }
    const batch = await this.batch(db, item.batch_id);
    const accounts = await db.query<{
      id: string;
      user_id: string | null;
      status: string;
      country: string;
      legal_entity: string;
      ledger_account_id: string | null;
    }>(
      `SELECT id, user_id, status, country, legal_entity, ledger_account_id
         FROM app.payment_accounts WHERE id IN ($1, $2) ORDER BY id FOR SHARE`,
      [item.payer_account_id, item.payee_account_id],
    );
    const org = accounts.rows.find((a) => a.id === item.payer_account_id)!;
    const payee = accounts.rows.find((a) => a.id === item.payee_account_id)!;
    if (!(await this.rulesUnchanged(db, item, org.country))) {
      return {
        error: new ApiError('QUOTE_CHANGED', 'Fees or taxes changed; upload a new version', {
          reason: 'PRICING_CHANGED',
        }),
      };
    }
    if (org.status !== 'ACTIVE' || !org.ledger_account_id) {
      throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot send payments');
    }
    if (payee.status !== 'ACTIVE' || !payee.ledger_account_id) {
      // Never to another account: the line is refused with its reason (spec ch. 8).
      await this.finish(db, item, 'FAILED', userId, correlationId, {
        reason: 'BENEFICIARY_UNAVAILABLE',
      });
      return {
        error: new ApiError('BENEFICIARY_UNAVAILABLE', 'This account cannot receive payments'),
      };
    }

    const total = BigInt(item.total_debit_minor!);
    const posted = await ledgerCall(
      async () =>
        this.ledger.post(
          {
            reference: `payroll:${item.id}`,
            legalEntity: org.legal_entity,
            currency: item.currency,
            businessDate: await businessDate(db),
            originOrderRef: item.id,
            lines: await this.postingLines(
              db,
              item,
              org.legal_entity,
              org.ledger_account_id!,
              payee.ledger_account_id!,
            ),
          },
          db,
        ),
      total,
    );
    await this.finish(db, item, 'PAID', userId, correlationId, {
      journalTransactionId: posted.transactionId,
    });
    if (payee.user_id) {
      await enqueueOutbox(db, {
        topic: 'payroll.received',
        aggregateType: 'payroll_item',
        aggregateId: item.id,
        dedupeKey: `${item.id}:payee`,
        payload: { payroll_item_id: item.id, user_id: payee.user_id },
      });
    }
    await this.audit.record(
      {
        actorUserId: userId,
        action: 'PAYROLL_LINE_PAID',
        objectType: 'payroll_item',
        objectId: item.id,
        correlationId,
        details: { batch_id: batch.id, version_no: version.version_no },
      },
      db,
    );
    const fresh = await this.item(db, item.id);
    const payees = await this.payees(db, [fresh.payee_account_id]);
    return { view: itemView(fresh, version, payees, canPay(m, version, userId)) };
  }

  // ------------------------------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------------------------------

  private async finish(
    db: Queryable,
    item: ItemRow,
    to: 'PAID' | 'FAILED',
    userId: string,
    correlationId: string | null,
    opts: { reason?: string; journalTransactionId?: string },
  ) {
    await db.query(
      `UPDATE app.payroll_items
          SET status = $2, status_reason = $3, paid_by = $4, journal_transaction_id = $5,
              paid_at = CASE WHEN $2 = 'PAID' THEN now() END, updated_at = now()
        WHERE id = $1`,
      [item.id, to, opts.reason ?? null, userId, opts.journalTransactionId ?? null],
    );
    await event(db, {
      batchId: item.batch_id,
      versionId: item.version_id,
      itemId: item.id,
      name: to === 'PAID' ? 'LINE_PAID' : 'LINE_REFUSED',
      actorUserId: userId,
      correlationId,
      reference: opts.journalTransactionId ? `payroll:${item.id}` : (opts.reason ?? null),
    });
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
      // Salaries are paid from the Business portal only.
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

  private async rulesUnchanged(db: Queryable, item: ItemRow, country: string) {
    try {
      const rules = await this.pricing.resolve(
        {
          operationType: 'PAYROLL',
          country,
          currency: item.currency,
          principalMinor: BigInt(item.net_minor),
        },
        db,
      );
      const now = rules.taxes.map((t) => t.id).sort();
      const then = item.taxes!.map((t) => t.tax_rule_id).sort();
      return (
        rules.fee.id === item.fee_rule_id &&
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
    item: ItemRow,
    legalEntity: string,
    orgLedger: string,
    payeeLedger: string,
  ): Promise<PostingLine[]> {
    // The employer pays net + fee + tax; the employee receives the net, nothing withheld (TC-D12).
    const lines: PostingLine[] = [
      {
        accountId: orgLedger,
        side: 'DEBIT',
        amountMinor: BigInt(item.total_debit_minor!),
        businessRef: 'TOTAL_DEBIT',
      },
      {
        accountId: payeeLedger,
        side: 'CREDIT',
        amountMinor: BigInt(item.net_minor),
        businessRef: 'SALARY_NET',
      },
    ];
    const fee = BigInt(item.fee_minor!);
    if (fee > 0n) {
      const feeAccount = await this.ledger.systemAccount(
        {
          legalEntity,
          currency: item.currency,
          family: 'FEE_REVENUE',
          code: 'FEE_REVENUE:PAYROLL',
        },
        db,
      );
      lines.push({ accountId: feeAccount, side: 'CREDIT', amountMinor: fee, businessRef: 'FEE' });
    }
    for (const t of item.taxes!) {
      const amount = BigInt(t.amount_minor);
      if (amount === 0n) continue;
      const taxAccount = await this.ledger.systemAccount(
        {
          legalEntity,
          currency: item.currency,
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

  /**
   * NO KEY UPDATE: uploads, validations and approvals of one batch still run one at a time, but a
   * line being paid can still insert its event (a foreign key to the batch takes KEY SHARE). With
   * FOR UPDATE, an upload (batch, then version) and a payment (version, then the event's key
   * check on the batch) deadlocked.
   */
  private async batch(db: Queryable, batchId: string, lock = false): Promise<BatchRow> {
    const { rows } = await db.query<BatchRow>(
      `SELECT * FROM app.payroll_batches WHERE id = $1${lock ? ' FOR NO KEY UPDATE' : ''}`,
      [batchId],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return rows[0];
  }

  private async liveVersion(db: Queryable, batchId: string, lock = false) {
    const { rows } = await db.query<VersionRow>(
      `SELECT * FROM app.payroll_batch_versions WHERE batch_id = $1 AND status <> 'SUPERSEDED'
       ${lock ? 'FOR UPDATE' : ''}`,
      [batchId],
    );
    return rows[0];
  }

  private async versionOf(db: Queryable, batchId: string, versionNo: number | undefined) {
    if (versionNo === undefined) return this.liveVersion(db, batchId);
    const { rows } = await db.query<VersionRow>(
      'SELECT * FROM app.payroll_batch_versions WHERE batch_id = $1 AND version_no = $2',
      [batchId, versionNo],
    );
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return rows[0];
  }

  private async versionById(db: Queryable, id: string) {
    return (
      await db.query<VersionRow>('SELECT * FROM app.payroll_batch_versions WHERE id = $1', [id])
    ).rows[0];
  }

  private async items(db: Queryable, versionId: string) {
    return (
      await db.query<ItemRow>(
        'SELECT * FROM app.payroll_items WHERE version_id = $1 ORDER BY line_no',
        [versionId],
      )
    ).rows;
  }

  private async item(db: Queryable, itemId: string): Promise<ItemRow> {
    const { rows } = await db.query<ItemRow>('SELECT * FROM app.payroll_items WHERE id = $1', [
      itemId,
    ]);
    if (!rows[0]) throw new ApiError('NOT_FOUND', 'Not found');
    return rows[0];
  }

  private async payees(db: Queryable, ids: (string | null)[]) {
    const wanted = [...new Set(ids.filter((i): i is string => Boolean(i)))];
    if (!wanted.length) return new Map<string, PayeeRow>();
    const { rows } = await db.query<PayeeRow>(
      `SELECT pa.id, pa.user_id, pa.status, pa.currency, pa.ledger_account_id,
              pp.given_name, pp.family_name
         FROM app.payment_accounts pa LEFT JOIN app.person_profiles pp ON pp.user_id = pa.user_id
        WHERE pa.id = ANY($1::uuid[])`,
      [wanted],
    );
    return new Map(rows.map((r) => [r.id, r]));
  }

  private async view(db: Queryable, batchId: string, userId: string, m: Membership) {
    const batch = await this.batch(db, batchId);
    const version = await this.liveVersion(db, batchId);
    let summary = null;
    if (version) {
      const items = await this.items(db, version.id);
      const by = (s: ItemStatus) => items.filter((i) => i.status === s && !i.errors.length);
      const remaining = by('PENDING').reduce((n, i) => n + BigInt(i.total_debit_minor ?? '0'), 0n);
      const available = (
        await this.ledger.getBalance(
          (
            await db.query<{ ledger_account_id: string }>(
              'SELECT ledger_account_id FROM app.payment_accounts WHERE id = $1',
              [batch.payment_account_id],
            )
          ).rows[0]!.ledger_account_id,
          db,
        )
      ).availableMinor;
      const checked = version.validated_at !== null;
      summary = {
        version_no: version.version_no,
        status: version.status,
        line_count: version.line_count,
        checked,
        error_count: version.error_count,
        payable_count: version.payable_count,
        counts: {
          pending: by('PENDING').length,
          skipped: by('SKIPPED').length,
          paid: by('PAID').length,
          failed: by('FAILED').length,
          with_errors: items.filter((i) => i.errors.length > 0).length,
        },
        total_net_minor: version.total_net_minor,
        total_debit_minor: version.total_debit_minor,
        remaining_debit_minor: checked ? remaining.toString() : null,
        // Spec ch. 8 "provisions": enough available money for what remains to pay.
        funds_sufficient: checked ? available >= remaining : null,
        // What the approver agrees to; recomputed and compared at approval.
        content_hash:
          version.content_hash ??
          (version.status === 'VALIDATED' ? contentHash(batch, version, items) : null),
        prepared_by_me: version.prepared_by === userId,
        approved_by_me: version.approved_by === userId,
        can_approve:
          version.status === 'VALIDATED' &&
          can(m.role, 'payroll.approve') &&
          version.prepared_by !== userId,
        can_pay: canPay(m, version, userId),
        approved_at: version.approved_at?.toISOString() ?? null,
        payable_until: version.payable_until?.toISOString() ?? null,
        simulation: items.some((i) => i.placeholder_pricing),
      };
    }
    return {
      payroll_batch_id: batch.id,
      organization_id: batch.organization_id,
      period: batch.period,
      currency: batch.currency,
      label: batch.label,
      created_at: batch.created_at.toISOString(),
      version: summary,
    };
  }
}

/** Who may pay a line: an approver who did not prepare the version (spec ch. 4 "Préparateur"). */
function checkPayer(m: Membership, version: VersionRow, userId: string): void {
  if (!can(m.role, 'payroll.approve')) throw new ApiError('PERMISSION_DENIED', 'Permission denied');
  if (version.prepared_by === userId) {
    throw new ApiError('PERMISSION_DENIED', 'Another member must pay this payroll', {
      reason: 'SECOND_APPROVER_REQUIRED',
    });
  }
}

function canPay(m: Membership, version: VersionRow, userId: string): boolean {
  return (
    version.status === 'APPROVED' &&
    can(m.role, 'payroll.approve') &&
    version.prepared_by !== userId
  );
}

function payable(version: VersionRow, item: ItemRow): void {
  if (version.status !== 'APPROVED') {
    throw new ApiError('CONFLICT', 'This version is not approved', { status: version.status });
  }
  if (item.status === 'PAID' || item.status === 'SKIPPED') {
    throw new ApiError('CONFLICT', 'This line is already paid', { reason: 'ALREADY_PAID' });
  }
  if (item.status !== 'PENDING') {
    throw new ApiError('CONFLICT', 'This line was refused', { status: item.status });
  }
}

/** Fingerprint of every line of a version as checked (spec ch. 17 PayrollBatch "empreinte"). */
function contentHash(batch: BatchRow, version: VersionRow, items: ItemRow[]): string {
  return sha256Hex(
    stableStringify({
      v: 1,
      batch_id: batch.id,
      organization_id: batch.organization_id,
      payer_account_id: batch.payment_account_id,
      period: batch.period,
      currency: batch.currency,
      version_id: version.id,
      version_no: version.version_no,
      lines: items.map((i) => ({
        line_no: i.line_no,
        line_reference: i.line_reference,
        payee_account_id: i.payee_account_id,
        net_minor: i.net_minor,
        fee_minor: i.fee_minor,
        tax_total_minor: i.tax_total_minor,
        total_debit_minor: i.total_debit_minor,
        fee_rule_id: i.fee_rule_id,
        tax_rule_ids: (i.taxes ?? []).map((t) => t.tax_rule_id),
        adjustment_reason: i.adjustment_reason,
        status: i.status,
      })),
    }),
  );
}

/** What the payer of one line agrees to: the line, its price, and its approved version. */
function itemHash(item: ItemRow, version: VersionRow): string {
  return quoteHash({
    quoteId: item.id,
    operationType: 'PAYROLL',
    payerAccountId: item.payer_account_id,
    payeeAccountId: item.payee_account_id!,
    currency: item.currency,
    principalMinor: BigInt(item.net_minor),
    feeMinor: BigInt(item.fee_minor!),
    feeRuleId: item.fee_rule_id!,
    taxes: item.taxes!.map((t) => ({
      taxRuleId: t.tax_rule_id,
      taxCode: t.tax_code,
      version: t.version,
      amountMinor: BigInt(t.amount_minor),
    })),
    totalDebitMinor: BigInt(item.total_debit_minor!),
    recipientCreditMinor: BigInt(item.net_minor),
    expiresAt: version.payable_until!,
    payrollContentHash: version.content_hash,
  });
}

function itemView(
  i: ItemRow,
  version: VersionRow,
  payees: Map<string, PayeeRow>,
  payerMayPay: boolean,
) {
  const p = i.payee_account_id ? payees.get(i.payee_account_id) : undefined;
  return {
    payroll_item_id: i.id,
    line_no: i.line_no,
    line_reference: i.line_reference,
    account_number: i.account_number,
    // Shown for control before approval (spec ch. 8 "afficher le titulaire").
    holder_display_name: p?.given_name ? displayName(p.given_name, p.family_name!) : null,
    currency: i.currency,
    net_minor: i.net_minor,
    fee_minor: i.fee_minor,
    tax_total_minor: i.tax_total_minor,
    taxes: i.taxes ? taxesView(i.taxes) : null,
    total_debit_minor: i.total_debit_minor,
    adjustment_reason: i.adjustment_reason,
    errors: i.errors,
    status: i.status,
    status_reason: i.status_reason,
    can_pay: payerMayPay && i.status === 'PENDING' && i.errors.length === 0,
    paid_at: i.paid_at?.toISOString() ?? null,
    version_no: version.version_no,
    simulation: i.placeholder_pricing ?? false,
  };
}

async function event(
  db: Queryable,
  e: {
    batchId: string;
    versionId?: string | null;
    itemId?: string | null;
    name: string;
    actorUserId: string | null;
    correlationId: string | null;
    reference?: string | null;
  },
) {
  await db.query(
    `INSERT INTO app.payroll_events (batch_id, version_id, item_id, event, actor_user_id,
       correlation_id, reference)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      e.batchId,
      e.versionId ?? null,
      e.itemId ?? null,
      e.name,
      e.actorUserId,
      e.correlationId,
      e.reference ?? null,
    ],
  );
}

function authorizationRequired(): ApiError {
  return new ApiError('AUTHORIZATION_REQUIRED', 'Confirm this salary again with your PIN');
}

async function ledgerCall<T>(fn: () => Promise<T>, total: bigint): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof LedgerError && err.code === 'INSUFFICIENT_FUNDS') {
      throw new ApiError('INSUFFICIENT_FUNDS', 'The employer account cannot cover this salary', {
        total_debit_minor: total.toString(),
      });
    }
    if (err instanceof LedgerError && err.code === 'ACCOUNT_RESTRICTED') {
      throw new ApiError('ACCOUNT_RESTRICTED', 'This account cannot send payments');
    }
    throw err;
  }
}
