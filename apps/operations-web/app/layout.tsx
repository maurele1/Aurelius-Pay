import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { Providers } from '../src/services';
import './globals.css';

export const metadata: Metadata = { title: 'AURELIUS PAY Opérations', robots: { index: false } };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="fr">
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
