import { renderHook } from '@testing-library/react-native';
import {
  disableAppSwitcherProtectionAsync,
  enableAppSwitcherProtectionAsync,
  usePreventScreenCapture,
} from 'expo-screen-capture';
import { SCREEN_PROTECTION_KEY, useScreenProtection } from './screen-protection';

describe('screen protection (L-1)', () => {
  it('blocks capture app-wide under its own key and blurs the app switcher', async () => {
    const { unmount } = await renderHook(() => useScreenProtection());
    expect(usePreventScreenCapture).toHaveBeenCalledWith(SCREEN_PROTECTION_KEY);
    expect(enableAppSwitcherProtectionAsync).toHaveBeenCalled();
    await unmount();
    expect(disableAppSwitcherProtectionAsync).toHaveBeenCalled();
  });
});
