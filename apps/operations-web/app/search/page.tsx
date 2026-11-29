'use client';

import { type FormEvent, useState } from 'react';
import type { QueueItem } from '../../src/api/client';
import { useI18n } from '../../src/i18n';
import { useServices } from '../../src/services';
import { Field, Notice, Page, useErrorText, useSignedIn } from '../../src/ui/components';
import { CaseList } from '../../src/ui/cases';

/**
 * Finds the open cases of a case reference (DS-…) or an account number, never a name. Every search
 * is logged; the results say what the cases are about, not who.
 */
export default function SearchPage() {
  const { t } = useI18n();
  const { api } = useServices();
  const signedIn = useSignedIn();
  const errorText = useErrorText();
  const [q, setQ] = useState('');
  const [items, setItems] = useState<QueueItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!signedIn) return null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setItems((await api.search(q.trim())).items);
    } catch (err) {
      setItems(null);
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page title={t('search.title')} nav>
      <form onSubmit={(e) => void submit(e)}>
        <Field label={t('search.query')} name="q" value={q} onChange={setQ} />
        <p className="notice info">{t('search.help')}</p>
        <button type="submit" disabled={busy || q.trim().length < 4}>
          {t('search.submit')}
        </button>
      </form>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {items ? <CaseList items={items} empty={t('search.empty')} /> : null}
    </Page>
  );
}
