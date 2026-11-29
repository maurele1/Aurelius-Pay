import { Injectable, type PipeTransform } from '@nestjs/common';
import { z } from 'zod';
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

const uuidSchema = z.uuid();

/** Route parameter that must be a UUID; anything else is VALIDATION_FAILED, like a bad body. */
@Injectable()
export class UuidParam implements PipeTransform<unknown, string> {
  transform(value: unknown): string {
    const result = uuidSchema.safeParse(value);
    if (!result.success)
      throw new ApiError('VALIDATION_FAILED', 'Invalid request', { fields: ['id'] });
    return result.data;
  }
}
