import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import CountriesPage from '../../app/countries/page';
import { fakeApi as scripted, renderPage, signIn, tokens } from './fake';

const fakeApi: typeof scripted = (routes) =>
  scripted({ 'POST /auth/passkeys/login': () => tokens(), ...routes });

const cameroon = {
  code: 'CM',
  currency: 'XAF',
  time_zone: 'Africa/Douala',
  opening_enabled: true,
  partner_bank: 'SIMULATED',
  partner_bank_name: null,
  link_domain: null,
  hosting_provider: null,
  hosting_region: null,
  updated_at: '2026-12-08T08:00:00Z',
  pending_request_id: null as string | null,
};
const list =
  (canPrepare: boolean, countries = [cameroon]) =>
  () => ({
    status: 200,
    body: {
      countries,
      currencies: ['XAF', 'XOF'],
      bank_connectors: ['SIMULATED'],
      can_prepare: canPrepare,
      simulation: true,
    },
  });
const field = (name: string, value: string) =>
  fireEvent.change(document.querySelector(`[name="${name}"]`)!, { target: { value } });

describe('countries in the operations portal', () => {
  it('compliance prepares a new country; finance approves it elsewhere', async () => {
    let sent: unknown;
    const { api } = fakeApi({
      'GET /ops/countries': list(true),
      'POST /ops/requests': (b) => {
        sent = b;
        return { status: 201, body: { request_id: 'r1' } };
      },
    });
    await signIn(api);
    renderPage(<CountriesPage />, api);
    const card = await screen.findByTestId('country-CM');
    expect(within(card).getByTestId('country-bank').textContent).toContain('SIMULATED');
    fireEvent.click(screen.getByTestId('add-country'));
    const prepare = screen.getByTestId<HTMLButtonElement>('prepare-country');
    expect(prepare.disabled).toBe(true);
    field('code', 'ga');
    field('time_zone', 'Africa/Libreville');
    field('partner_bank_name', 'Banque partenaire');
    field('link_domain', 'GA.example.com');
    expect(screen.getByTestId('domain-help')).toBeTruthy();
    field('hosting_provider', 'Fournisseur');
    field('hosting_region', 'Région');
    field('reason', 'Ouverture décidée');
    fireEvent.click(prepare);
    await waitFor(() =>
      expect(screen.getByTestId('country-form').textContent).toContain('finance'),
    );
    expect(sent).toEqual({
      kind: 'COUNTRY_CHANGE',
      reason: 'Ouverture décidée',
      country: {
        code: 'GA',
        currency: 'XAF',
        time_zone: 'Africa/Libreville',
        opening_enabled: false,
        partner_bank: 'SIMULATED',
        partner_bank_name: 'Banque partenaire',
        link_domain: 'ga.example.com',
        hosting_provider: 'Fournisseur',
        hosting_region: 'Région',
      },
    });
  });

  it('a change keeps the currency and sends the whole row', async () => {
    let sent: { country?: Record<string, unknown> } = {};
    const { api } = fakeApi({
      'GET /ops/countries': list(true),
      'POST /ops/requests': (b) => {
        sent = b as typeof sent;
        return { status: 201, body: { request_id: 'r2' } };
      },
    });
    await signIn(api);
    renderPage(<CountriesPage />, api);
    fireEvent.click(await screen.findByTestId('edit-CM'));
    expect(document.querySelector('[name="currency"]')).toBeNull();
    field('hosting_region', 'af-south-1');
    field('reason', 'Région du pilote');
    fireEvent.click(screen.getByTestId('prepare-country'));
    await waitFor(() => expect(sent.country).toBeDefined());
    expect(sent.country).toMatchObject({
      code: 'CM',
      currency: 'XAF',
      hosting_region: 'af-south-1',
    });
  });

  it('a reader sees the countries and a pending change, without any action', async () => {
    const { api } = fakeApi({
      'GET /ops/countries': list(false, [{ ...cameroon, pending_request_id: 'r9' }]),
    });
    await signIn(api);
    renderPage(<CountriesPage />, api);
    const card = await screen.findByTestId('country-CM');
    expect(within(card).getByTestId('country-pending')).toBeTruthy();
    expect(screen.queryByTestId('add-country')).toBeNull();
    expect(within(card).queryByRole('button')).toBeNull();
  });
});
