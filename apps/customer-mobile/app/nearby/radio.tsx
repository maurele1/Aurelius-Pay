import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  decodeRadioPayload,
  encodeRadioPayload,
  type RadioPeer,
  type RadioState,
} from '../../src/lib/radio';
import { useServices } from '../../src/services';
import { Body, Button, Heading, Loading, Notice, Screen } from '@aurelius/ui/src/components';
import { useErrorText } from '@aurelius/ui/src/state';

const POLL_MS = 2000;

type Phase =
  | { kind: 'checking' }
  | { kind: 'blocked'; state: RadioState }
  | { kind: 'searching'; sessionId: string; expiresAt: number }
  | { kind: 'expired' }
  | { kind: 'error'; message: string };

/**
 * Nearby over Bluetooth (ADR-0021), behind `proximity_ble_enabled`. This phone opens its own
 * session, publishes only its opaque reference and lists the AP phones it hears. The person picks
 * one explicitly (several phones may be around); the server then pairs the two and each sees the
 * other's verified identity. Radio stops on leaving, on pairing and at expiry. Whatever fails,
 * QR, AP code and favorites stay one tap away.
 */
export default function NearbyRadio() {
  const { t } = useTranslation();
  const { api, radio } = useServices();
  const router = useRouter();
  const toText = useErrorText();
  const errorText = useRef(toText);
  errorText.current = toText;
  const { accountId } = useLocalSearchParams<{ accountId?: string }>();
  const [phase, setPhase] = useState<Phase>({ kind: 'checking' });
  const [peers, setPeers] = useState<RadioPeer[]>([]);
  const [busy, setBusy] = useState(false);
  const own = useRef<{ id: string; reference: string } | null>(null);

  const start = async (ask: boolean) => {
    setPhase({ kind: 'checking' });
    try {
      let state = await radio.state();
      if (state !== 'ready' && state !== 'unsupported' && ask)
        state = await radio.requestPermission();
      if (state !== 'ready') {
        setPhase({ kind: 'blocked', state });
        return;
      }
      const s = await api.openProximity(accountId || undefined, 'BLE');
      own.current = { id: s.session_id, reference: s.reference };
      await radio.advertise(encodeRadioPayload(s.reference));
      await radio.scan((payload, deviceId, rssi) => {
        const reference = decodeRadioPayload(payload);
        if (!reference || reference === own.current?.reference) return;
        setPeers((list) => {
          const others = list.filter((p) => p.deviceId !== deviceId);
          return [...others, { deviceId, reference, rssi }].sort(
            (a, b) => (b.rssi ?? -999) - (a.rssi ?? -999),
          );
        });
      });
      setPhase({
        kind: 'searching',
        sessionId: s.session_id,
        expiresAt: Date.parse(s.expires_at),
      });
    } catch (e) {
      await radio.stop();
      setPhase({ kind: 'error', message: errorText.current(e) });
    }
  };

  // Start once (on mount); always stop the radio when leaving the screen.
  useEffect(() => {
    void start(false);
    return () => void radio.stop();
  }, []);

  // While searching: follow our own session (the partner may pick us) and stop at expiry.
  const sessionId = phase.kind === 'searching' ? phase.sessionId : null;
  const expiresAt = phase.kind === 'searching' ? phase.expiresAt : 0;
  useEffect(() => {
    if (!sessionId) return;
    const timer = setInterval(() => {
      if (Date.now() >= expiresAt) {
        void radio.stop();
        setPhase({ kind: 'expired' });
        return;
      }
      api.proximitySession(sessionId).then(
        (s) => {
          if (s.status === 'PAIRED' || s.status === 'READY') {
            void radio.stop();
            router.replace({ pathname: '/nearby/[id]', params: { id: s.session_id } });
          }
        },
        () => undefined,
      );
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [api, radio, router, sessionId, expiresAt]);

  const pick = async (peer: RadioPeer) => {
    setBusy(true);
    try {
      await radio.stop();
      const joined = await api.joinProximity(peer.reference, accountId || undefined);
      // Our own session is no longer needed: one session per pair.
      if (own.current) await api.cancelProximity(own.current.id).catch(() => undefined);
      router.replace({ pathname: '/nearby/[id]', params: { id: joined.session_id } });
    } catch (e) {
      setPhase({ kind: 'error', message: errorText.current(e) });
    } finally {
      setBusy(false);
    }
  };

  const fallback = (
    <>
      <Button
        label={t('nearby.useQr')}
        onPress={() => router.replace('/nearby')}
        variant="secondary"
        testID="radio-use-qr"
      />
      <Button
        label={t('nearby.fallback')}
        onPress={() => router.replace('/send')}
        variant="secondary"
        testID="radio-fallback"
      />
    </>
  );

  return (
    <Screen title={t('nearby.radioTitle')}>
      {phase.kind === 'checking' ? <Loading /> : null}
      {phase.kind === 'blocked' ? (
        <>
          <Notice tone="error">{t(`nearby.radioState.${phase.state}`)}</Notice>
          {phase.state !== 'unsupported' ? (
            <Button
              label={t('nearby.radioAllow')}
              onPress={() => void start(true)}
              testID="radio-allow"
            />
          ) : null}
          {fallback}
        </>
      ) : null}
      {phase.kind === 'searching' ? (
        <>
          <Heading>{t('nearby.radioSearching')}</Heading>
          <Body muted>{t('nearby.radioNotice')}</Body>
          {peers.length === 0 ? <Body muted>{t('nearby.radioNone')}</Body> : null}
          {peers.map((p, i) => (
            <Button
              key={p.deviceId}
              label={t('nearby.radioPeer', { n: i + 1 })}
              onPress={() => void pick(p)}
              variant="secondary"
              disabled={busy}
              testID={`radio-peer-${i}`}
            />
          ))}
          {fallback}
        </>
      ) : null}
      {phase.kind === 'expired' ? (
        <>
          <Notice>{t('nearby.ended.EXPIRED')}</Notice>
          <Button
            label={t('nearby.restart')}
            onPress={() => void start(false)}
            testID="radio-restart"
          />
          {fallback}
        </>
      ) : null}
      {phase.kind === 'error' ? (
        <>
          <Notice tone="error">{phase.message}</Notice>
          {fallback}
        </>
      ) : null}
    </Screen>
  );
}
