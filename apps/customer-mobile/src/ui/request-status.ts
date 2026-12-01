/** i18n key of a payment request status (named in words, never by color alone). */
export function requestStatusKey(status: string): string {
  return ['OPEN', 'PAID', 'DECLINED', 'CANCELLED', 'EXPIRED'].includes(status)
    ? `requests.status.${status}`
    : 'requests.status.OTHER';
}
