import type pg from 'pg';
import { generateAccountNumber } from '../accounts/account-number.js';
import { SIMULATED_LEGAL_ENTITY } from '../accounts/accounts.policy.js';

export type BillerCategory = 'ELECTRICITY' | 'WATER' | 'SCHOOL' | 'HEALTH' | 'RENT';

/**
 * The SIMULATED billers of development and tests. Fictional names only: never the name of a real
 * company. Each one is an organization (SIMULATED KYB) with its own business account.
 */
export const SIMULATED_BILLERS: ReadonlyArray<{
  code: string;
  displayName: string;
  category: BillerCategory;
  confirmsPayments: boolean;
}> = [
  {
    code: 'SIM_ELECTRICITY',
    displayName: 'Lumière Simulée',
    category: 'ELECTRICITY',
    confirmsPayments: true,
  },
  { code: 'SIM_WATER', displayName: 'Eau Fictive', category: 'WATER', confirmsPayments: true },
  { code: 'SIM_SCHOOL', displayName: 'École Exemple', category: 'SCHOOL', confirmsPayments: true },
  { code: 'SIM_HEALTH', displayName: 'Clinique Démo', category: 'HEALTH', confirmsPayments: true },
  { code: 'SIM_RENT', displayName: 'Résidence Démo', category: 'RENT', confirmsPayments: false },
];

const SEED_USER_HANDLE = 'seed:simulated-billers';

/**
 * Registers the SIMULATED billers (development and tests only; refused in production). Runs as the
 * schema owner, in one transaction, and is idempotent: a biller that exists is left as it is.
 */
export async function seedSimulatedBillers(client: pg.ClientBase, appEnv: string): Promise<void> {
  if (appEnv === 'production') {
    throw new Error('Simulated billers are fictional and must never be loaded in production');
  }
  await client.query('BEGIN');
  try {
    // The organizations need a creator; this technical user has no passkey and cannot sign in.
    await client.query(
      `INSERT INTO app.users (webauthn_handle, language, country, terms_version, terms_accepted_at)
       VALUES ($1, 'fr', 'CM', 'seed', now()) ON CONFLICT (webauthn_handle) DO NOTHING`,
      [SEED_USER_HANDLE],
    );
    const seedUser = (
      await client.query<{ id: string }>('SELECT id FROM app.users WHERE webauthn_handle = $1', [
        SEED_USER_HANDLE,
      ])
    ).rows[0]!.id;

    for (const b of SIMULATED_BILLERS) {
      const exists = await client.query('SELECT 1 FROM app.billers WHERE code = $1', [b.code]);
      if (exists.rowCount) continue;
      const org = await client.query<{ id: string }>(
        `INSERT INTO app.organizations (legal_name, trade_name, registration_number, country, address,
           status, kyb_status, kyb_simulation, created_by_user_id, activated_at)
         VALUES ($1, $2, $3, 'CM', 'Adresse fictive (simulation)', 'ACTIVE', 'VERIFIED', true, $4, now())
         RETURNING id`,
        [`${b.displayName} (simulation)`, b.displayName, `SIM-${b.code}`, seedUser],
      );
      const orgId = org.rows[0]!.id;
      const account = await client.query<{ id: string }>(
        `INSERT INTO app.payment_accounts (organization_id, legal_entity, country, currency, status, kyc_status)
         VALUES ($1, $2, 'CM', 'XAF', 'VERIFICATION_PENDING', 'VERIFIED') RETURNING id`,
        [orgId, SIMULATED_LEGAL_ENTITY],
      );
      const accountId = account.rows[0]!.id;
      // A collision is astronomically unlikely here; the unique constraint still guards it.
      const number = generateAccountNumber('CM');
      await client.query(
        'INSERT INTO app.account_numbers (account_number, payment_account_id) VALUES ($1, $2)',
        [number, accountId],
      );
      const ledger = await client.query<{ id: string }>(
        `SELECT ledger.open_account($1, 'XAF', 'BUSINESS_LIABILITY', $2, $3, false) AS id`,
        [SIMULATED_LEGAL_ENTITY, `WALLET:${accountId}`, accountId],
      );
      await client.query(
        `UPDATE app.payment_accounts
            SET status = 'ACTIVE', account_number = $2, ledger_account_id = $3, activated_at = now()
          WHERE id = $1`,
        [accountId, number, ledger.rows[0]!.id],
      );
      await client.query(
        `INSERT INTO app.account_status_history (payment_account_id, from_status, to_status, reason, actor_user_id)
         VALUES ($1, 'VERIFICATION_PENDING', 'ACTIVE', 'Simulated biller (seed)', $2)`,
        [accountId, seedUser],
      );
      await client.query(
        `INSERT INTO app.billers (code, display_name, category, organization_id, connector, simulation, confirms_payments)
         VALUES ($1, $2, $3, $4, 'SIMULATED', true, $5)`,
        [b.code, b.displayName, b.category, orgId, b.confirmsPayments],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}
