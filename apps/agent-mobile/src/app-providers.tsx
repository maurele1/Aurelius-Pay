import { AppEnvProvider } from '@aurelius/ui/src/app-env';
import type { i18n } from 'i18next';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import { type Services, ServicesProvider } from './services';
import { CashFlowProvider } from './state/cash-flow';

export function AppProviders({
  services,
  i18n,
  children,
}: {
  services: Services;
  i18n: i18n;
  children: ReactNode;
}) {
  return (
    <ServicesProvider services={services}>
      <AppEnvProvider appEnv={services.appEnv}>
        <I18nextProvider i18n={i18n}>
          <CashFlowProvider>{children}</CashFlowProvider>
        </I18nextProvider>
      </AppEnvProvider>
    </ServicesProvider>
  );
}
