import { Loading } from '@aurelius/ui/src/components';
import { useResource } from '@aurelius/ui/src/state';
import { Redirect } from 'expo-router';
import { useServices } from '../src/services';

type Next = '/welcome' | '/till' | '/points';

/** Start: resume the AGENT session if this phone holds one, then the open till or the points. */
export default function Start() {
  const { api } = useServices();
  const next = useResource<Next>(async () => {
    if (!api.session.accessToken && !(await api.resume())) return '/welcome';
    const { tills } = await api.myTills('OPEN');
    return tills.length > 0 ? '/till' : '/points';
  }, [api]);
  if (next.phase === 'ready' && next.data) return <Redirect href={next.data} />;
  if (next.phase === 'loading') return <Loading />;
  return <Redirect href="/welcome" />;
}
