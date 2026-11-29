'use client';

import Link from 'next/link';
import { useI18n } from '../../src/i18n';
import { useServices } from '../../src/services';
import { CASE_SLUGS } from '../../src/api/client';
import { Page, useSignedIn } from '../../src/ui/components';
import { queuesFor } from '../../src/ui/cases';
import { StateView } from '../../src/ui/state';
import { useResource } from '../../src/ui/use-resource';

/** The signed-in staff member, their roles and the tools each role opens. */
export default function HomePage() {
  const { t } = useI18n();
  const { api } = useServices();
  const signedIn = useSignedIn();
  const { res, reload } = useResource(() => api.me(), [api]);
  if (!signedIn) return null;

  return (
    <Page title={t('nav.home')} nav>
      <StateView res={res} onRetry={reload}>
        {(me) => (
          <>
            <h2>{t('home.title', { name: me.display_name })}</h2>
            <section className="card">
              <h3>{t('home.roles')}</h3>
              <ul data-testid="my-roles">
                {me.roles.map((r) => (
                  <li key={r}>{t(`roles.${r}`)}</li>
                ))}
              </ul>
            </section>
            {me.roles.includes('ACCESS_ADMIN') ? (
              <p>
                <Link href="/staff">{t('home.accessAdmin')}</Link>
              </p>
            ) : null}
            {me.roles.includes('AUDITOR') ? (
              <p>
                <Link href="/requests">{t('home.auditor')}</Link>
              </p>
            ) : null}
            {queuesFor(me.roles).length > 0 ? (
              <section className="card">
                <h3>{t('home.queues')}</h3>
                <ul data-testid="my-queues">
                  {queuesFor(me.roles).map((q) => (
                    <li key={q}>
                      <Link href={`/queues/${CASE_SLUGS[q]}`}>{t(`queues.types.${q}`)}</Link>
                    </li>
                  ))}
                </ul>
                <p>
                  <Link href="/search">{t('home.search')}</Link>
                </p>
              </section>
            ) : null}
          </>
        )}
      </StateView>
    </Page>
  );
}
