import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { Providers } from '../src/services';
import { BRAND_NAME } from '../src/brand';
import './globals.css';

export const metadata: Metadata = { title: `${BRAND_NAME} Opérations`, robots: { index: false } };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="fr">
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
