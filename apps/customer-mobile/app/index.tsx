import { Redirect } from 'expo-router';
import { useServices } from '../src/services';
import { Loading } from '@aurelius/ui/src/components';
import { useResource } from '@aurelius/ui/src/state';

type Next = '/welcome' | '/home' | '/signup/identity' | '/signup/pin' | '/signup/backup-codes';

/** Start: resume the session if a refresh token is stored, then go where the customer left off. */
export default function Start() {
  const { api, settings } = useServices();
  const next = useResource<Next>(async () => {
    if (!api.session.accessToken && !(await api.resume())) return '/welcome';
    const registrationId = await settings.get('registration-id');
    if (registrationId) {
      const status = await api.registrationStatus(registrationId).catch(() => null);
      if (status?.next_step === 'SUBMIT_IDENTITY') return '/signup/identity';
      if (status?.next_step === 'CREATE_PIN') return '/signup/pin';
      if (status?.next_step === 'GENERATE_BACKUP_CODES') return '/signup/backup-codes';
    }
    return '/home';
  }, [api, settings]);
  if (next.phase === 'ready' && next.data) return <Redirect href={next.data} />;
  if (next.phase === 'loading') return <Loading />;
  return <Redirect href="/welcome" />;
}
