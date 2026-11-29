'use client';

import { useParams } from 'next/navigation';
import { caseTypeOf } from '../../../src/api/client';
import { AppError } from '../../../src/api/errors';
import { useI18n } from '../../../src/i18n';
import { useServices } from '../../../src/services';
import { Notice, Page, useSignedIn } from '../../../src/ui/components';
import { CaseList } from '../../../src/ui/cases';
import { StateView } from '../../../src/ui/state';
import { useResource } from '../../../src/ui/use-resource';

/** One work queue, oldest first. Nothing here says who the customer is. */
export default function QueuePage() {
  const { t } = useI18n();
  const { api } = useServices();
  const signedIn = useSignedIn();
  const { type: slug } = useParams<{ type: string }>();
  const type = caseTypeOf(slug);
  const { res, reload } = useResource(
    () => (type ? api.queue(type) : Promise.reject(new AppError('NOT_FOUND', 404, 'No queue'))),
    [api, type],
  );
  if (!signedIn) return null;
  if (!type) {
    return (
      <Page title={t('queues.title')} nav>
        <Notice tone="error">{t('errors.NOT_FOUND')}</Notice>
      </Page>
    );
  }
  return (
    <Page title={t(`queues.types.${type}`)} nav>
      <p className="notice info">{t(`queues.help.${type}`)}</p>
      <StateView res={res} onRetry={reload}>
        {(d) => <CaseList items={d.items} empty={t('queues.empty')} />}
      </StateView>
    </Page>
  );
}
