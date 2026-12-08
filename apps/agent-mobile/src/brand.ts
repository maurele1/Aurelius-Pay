import Constants from 'expo-constants';

/**
 * Brand name shown in the app. DEC-01 (name, brand, domains) is provisional, so the name comes
 * from EXPO_PUBLIC_BRAND_NAME at build time (app.config.ts → extra.brandName) and is never
 * written into screens or translations (they use {{brand}}).
 */
const extra = (Constants.expoConfig?.extra ?? {}) as { brandName?: string };
export const BRAND_NAME: string = extra.brandName?.trim() || 'AURELIUS PAY';
