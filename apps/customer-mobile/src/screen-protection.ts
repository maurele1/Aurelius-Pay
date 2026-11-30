import {
  disableAppSwitcherProtectionAsync,
  enableAppSwitcherProtectionAsync,
  usePreventScreenCapture,
} from 'expo-screen-capture';
import { useEffect } from 'react';

/** Key of the app-wide protection; a screen using its own key cannot lift it on unmount. */
export const SCREEN_PROTECTION_KEY = 'aurelius-app';

/**
 * Finding L-1 (MASVS-PLATFORM-3): every screen of this app shows a balance, a PIN pad, a receipt
 * or an account number, so screenshots and screen recording are blocked app-wide (FLAG_SECURE on
 * Android, which also blanks the recent-apps preview), and iOS blurs the app-switcher preview.
 */
export function useScreenProtection(): void {
  usePreventScreenCapture(SCREEN_PROTECTION_KEY);
  useEffect(() => {
    // Not available on every platform (web, older iOS): a failure leaves the capture block in place.
    enableAppSwitcherProtectionAsync().catch(() => undefined);
    return () => {
      disableAppSwitcherProtectionAsync().catch(() => undefined);
    };
  }, []);
}
