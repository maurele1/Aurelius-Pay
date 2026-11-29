import type { z } from 'zod';
import { ApiError } from './api-error.js';

/**
 * Validates an untrusted request body. Field names of failures are returned, never their values
 * (a value could be a PIN).
 */
export function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.infer<S> {
  const result = schema.safeParse(body);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((i) => i.path.join('.') || '(body)'))];
    throw new ApiError('VALIDATION_FAILED', 'Invalid request', { fields });
  }
  return result.data;
}
