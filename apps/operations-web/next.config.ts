import type { NextConfig } from 'next';

/**
 * APP_ENV selects the environment at build time. The portal calls the API through its own origin
 * (/v1 is proxied), so the browser never needs a cross-origin call and the API needs no CORS.
 */
const appEnv = process.env['APP_ENV'] ?? 'development';
const apiUrl = process.env['API_URL'] ?? (appEnv === 'production' ? '' : 'http://localhost:3000');
if (appEnv === 'production' && !apiUrl.startsWith('https://')) {
  throw new Error('API_URL must be an https URL when APP_ENV=production');
}

const securityHeaders = [
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
  {
    key: 'Content-Security-Policy',
    value: [
      "default-src 'self'",
      // Next.js inlines its bootstrap scripts; the dev server also needs eval.
      `script-src 'self' 'unsafe-inline'${appEnv === 'development' ? " 'unsafe-eval'" : ''}`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '),
  },
];

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  env: { NEXT_PUBLIC_APP_ENV: appEnv },
  rewrites: () => Promise.resolve([{ source: '/v1/:path*', destination: `${apiUrl}/v1/:path*` }]),
  headers: () => Promise.resolve([{ source: '/:path*', headers: securityHeaders }]),
};

export default config;
