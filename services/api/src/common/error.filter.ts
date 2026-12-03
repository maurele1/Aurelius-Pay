import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';
import { LedgerError } from '../ledger/ledger.errors.js';
import { stoppedCircuit } from '../operations/circuits.service.js';
import { ApiError, type ErrorCode } from './api-error.js';

const HTTP_TO_CODE: Record<number, ErrorCode> = {
  400: 'VALIDATION_FAILED',
  401: 'AUTHENTICATION_REQUIRED',
  403: 'PERMISSION_DENIED',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  413: 'VALIDATION_FAILED',
  415: 'VALIDATION_FAILED',
  429: 'RATE_LIMITED',
};

/**
 * Every error leaves as { error: { code, message, correlation_id } }. Internal details, stack traces
 * and database messages are never sent to the client (spec ch. 18: no secret in responses).
 */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger('Errors');

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const correlationId = (res.locals['correlationId'] as string | undefined) ?? null;
    const { status, code, message, details } = this.describe(exception);
    if (status >= 500) {
      // Only the error class and correlation id: messages from lower layers may contain data.
      this.logger.error(
        `${(exception as Error)?.name ?? 'Error'} correlation_id=${correlationId ?? '-'}`,
      );
    }
    res.status(status).json({
      error: { code, message, correlation_id: correlationId, ...(details ? { details } : {}) },
    });
  }

  private describe(exception: unknown): {
    status: number;
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown>;
  } {
    if (exception instanceof ApiError) {
      return {
        status: exception.status,
        code: exception.code,
        message: exception.message,
        ...(exception.details ? { details: exception.details } : {}),
      };
    }
    // An emergency stop (ADR-0024): no new error code outside spec ch. 18.
    const circuit = stoppedCircuit(exception);
    if (circuit) {
      return {
        status: 403,
        code: 'PERMISSION_DENIED',
        message: 'This service is paused for now',
        details: { reason: 'CIRCUIT_STOPPED', circuit },
      };
    }
    if (exception instanceof LedgerError) {
      const publicCodes: ErrorCode[] = [
        'INSUFFICIENT_FUNDS',
        'IDEMPOTENCY_CONFLICT',
        'ACCOUNT_RESTRICTED',
      ];
      const code = publicCodes.find((c) => c === exception.code) ?? 'INTERNAL_ERROR';
      const err = new ApiError(code, code === 'INTERNAL_ERROR' ? 'Internal error' : code);
      return { status: err.status, code, message: err.message };
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const code = HTTP_TO_CODE[status] ?? (status >= 500 ? 'INTERNAL_ERROR' : 'VALIDATION_FAILED');
      return { status, code, message: status === 404 ? 'Not found' : code };
    }
    return { status: 500, code: 'INTERNAL_ERROR', message: 'Internal error' };
  }
}
