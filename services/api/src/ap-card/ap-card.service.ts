import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { formatAccountNumber } from '../accounts/account-number.js';
import { FeatureFlagsService } from '../common/feature-flags.service.js';
import { displayName } from '../payments/beneficiaries.service.js';
import { PG_POOL } from '../tokens.js';

interface ReceiveRow {
  kind: 'PERSONAL' | 'BUSINESS';
  account_id: string;
  account_number: string;
  currency: string;
  account_status: string;
  organization_id: string | null;
  org_name: string | null;
  org_status: string | null;
  role: string | null;
  given_name: string | null;
  family_name: string | null;
  can_receive: boolean;
}

/**
 * GET /ap-card (guide "Intégrer la carte AP", ADR-0018): a view of what already exists. The AP
 * code is the account number assigned by the accounts service when the account opened; reading
 * the card never creates an account, a number or a balance. It shows where the holder can receive
 * (their own account and each business where they sell) and which channels the server allows. No
 * balance, no history: the card is an entry point, the existing screens show the rest.
 */
@Injectable()
export class ApCardService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    private readonly flags: FeatureFlagsService,
  ) {}

  async card(userId: string) {
    await this.flags.require('quick_pay_enabled');
    const flags = await this.flags.all();
    const { rows } = await this.pool.query<ReceiveRow>(
      `SELECT 'PERSONAL' AS kind, pa.id AS account_id, pa.account_number, pa.currency,
              pa.status AS account_status, NULL::uuid AS organization_id, NULL AS org_name,
              NULL AS org_status, NULL AS role, pp.given_name, pp.family_name,
              (pa.status = 'ACTIVE' AND u.status = 'ACTIVE') AS can_receive
         FROM app.payment_accounts pa
         JOIN app.users u ON u.id = pa.user_id
         JOIN app.person_profiles pp ON pp.user_id = pa.user_id
        WHERE pa.user_id = $1 AND pa.account_number IS NOT NULL
       UNION ALL
       SELECT 'BUSINESS', pa.id, pa.account_number, pa.currency, pa.status, o.id,
              coalesce(o.trade_name, o.legal_name), o.status, m.role, NULL, NULL,
              (pa.status = 'ACTIVE' AND o.status = 'ACTIVE')
         FROM app.organization_memberships m
         JOIN app.organizations o ON o.id = m.organization_id
         JOIN app.payment_accounts pa ON pa.organization_id = o.id
        WHERE m.user_id = $1 AND m.revoked_at IS NULL AND pa.account_number IS NOT NULL
          -- The sales side only: payroll roles do not receive for the shop.
          AND m.role IN ('OWNER', 'MANAGER', 'CASHIER')
        ORDER BY 1 DESC, 7`,
      [userId],
    );
    return {
      channels: {
        quick_pay: flags.quick_pay_enabled,
        payment_requests: flags.payment_requests_enabled,
        qr_receive: flags.qr_receive_enabled,
        proximity: flags.proximity_sessions_enabled,
        proximity_ble: flags.proximity_ble_enabled,
        nfc: flags.nfc_enabled,
      },
      receive_accounts: rows.map((r) => ({
        kind: r.kind,
        account_id: r.account_id,
        // The AP code: an address to receive, never a secret and never a right to debit.
        ap_code: r.account_number,
        ap_code_display: formatAccountNumber(r.account_number),
        // The name a payer sees after resolving the code.
        display_name:
          r.kind === 'BUSINESS' ? r.org_name! : displayName(r.given_name!, r.family_name!),
        currency: r.currency,
        status:
          r.kind === 'BUSINESS' && r.org_status !== 'ACTIVE' ? r.org_status! : r.account_status,
        can_receive: r.can_receive,
        ...(r.kind === 'BUSINESS' ? { organization_id: r.organization_id, role: r.role } : {}),
      })),
    };
  }
}
