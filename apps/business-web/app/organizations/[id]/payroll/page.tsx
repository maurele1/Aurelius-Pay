'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useI18n } from '../../../../src/i18n';
import { useServices } from '../../../../src/services';
import { Notice, Page } from '../../../../src/ui/components';
import { Funding, PayrollBatches, payrollRights } from '../../../../src/ui/payroll';
import { StateView } from '../../../../src/ui/state';
import { useResource } from '../../../../src/ui/use-resource';

/**
 * Salaries (spec ch. 8, ADR-0011): funding by bank transfer, payroll files, approval by a second
 * person, and payment line by line. Owners and payroll roles only; a manager or a cashier never
 * sees a salary (TC-D11), which the server enforces whatever this page shows.
 */
export default function PayrollPage() {
  const { id } = useParams<{ id: string }>();
  const { t } = useI18n();
  const { api } = useServices();
  const { res, reload } = useResource(() => api.organization(id), [api, id]);
  return (
    <Page title={t('payroll.title')}>
      <p>
        <Link href={`/organizations/${id}`}>{t('common.back')}</Link>
      </p>
      <StateView res={res} onRetry={reload}>
        {(org) => {
          const rights = payrollRights(org.my_role);
          if (!rights.view) return <Notice tone="error">{t('payroll.notAllowed')}</Notice>;
          return (
            <>
              <h2>{org.trade_name ?? org.legal_name}</h2>
              {rights.fund ? <Funding orgId={org.organization_id} canRequest /> : null}
              <PayrollBatches orgId={org.organization_id} role={org.my_role} />
            </>
          );
        }}
      </StateView>
    </Page>
  );
}
