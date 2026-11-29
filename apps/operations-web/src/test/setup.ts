import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

export const router = { push: vi.fn(), replace: vi.fn(), back: vi.fn() };
export const params: { id?: string; type?: string } = {};

vi.mock('next/navigation', () => ({
  useRouter: () => router,
  useParams: () => params,
}));

afterEach(() => {
  cleanup();
  router.push.mockReset();
  router.replace.mockReset();
});
