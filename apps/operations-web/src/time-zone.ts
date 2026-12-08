/**
 * Time zone of the accounting day shown in the portal (dates, default periods). It must be the
 * accounting time zone of app.platform_settings on the server (ADR-0026); it is a build setting
 * (NEXT_PUBLIC_ACCOUNTING_TIME_ZONE), never written in the pages.
 */
export const ACCOUNTING_TIME_ZONE: string =
  process.env.NEXT_PUBLIC_ACCOUNTING_TIME_ZONE?.trim() || 'Africa/Douala';
