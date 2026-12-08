/**
 * Brand name shown in the portal. DEC-01 (name, brand, domains) is provisional, so the name comes
 * from NEXT_PUBLIC_BRAND_NAME at build time and is never written into pages or translations
 * (they use {{brand}}).
 */
export const BRAND_NAME: string = process.env.NEXT_PUBLIC_BRAND_NAME?.trim() || 'AURELIUS PAY';
