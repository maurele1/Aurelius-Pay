import { Injectable } from '@nestjs/common';
import { ApiError } from '../common/api-error.js';
import type { Queryable } from '../common/audit.service.js';

/**
 * A staff member opens a customer's data only from a case, and each opening is logged with that
 * case (spec ch. 21, 23; Phase 8 plan, decision 3). A staff member never handles their own
 * customer account. The queues of the next parts call this before showing anything.
 */
@Injectable()
export class StaffAccessService {
  async open(
    db: Queryable,
    input: {
      staffUserId: string;
      subjectUserId: string;
      caseType: string;
      caseId: string;
      purpose: string;
    },
  ): Promise<void> {
    const { rows } = await db.query<{ own: boolean }>(
      `SELECT customer_user_id IS NOT DISTINCT FROM $2::uuid AS own
         FROM app.staff_members WHERE user_id = $1 AND status = 'ACTIVE'`,
      [input.staffUserId, input.subjectUserId],
    );
    if (!rows[0]) throw new ApiError('PERMISSION_DENIED', 'Permission denied');
    if (rows[0].own) {
      throw new ApiError('PERMISSION_DENIED', 'Not your own customer account', {
        reason: 'OWN_ACCOUNT',
      });
    }
    await db.query(
      `INSERT INTO app.staff_access_log (staff_user_id, subject_user_id, case_type, case_id, purpose)
       VALUES ($1, $2, $3, $4, $5)`,
      [input.staffUserId, input.subjectUserId, input.caseType, input.caseId, input.purpose],
    );
  }
}
