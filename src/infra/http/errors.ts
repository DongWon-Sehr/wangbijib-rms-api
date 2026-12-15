import type { FastifyError, FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { safeErrorLog } from '../logger/safe-error.js';

export type Details = Record<string, unknown>;

export class DomainError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: Details,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class ValidationError extends DomainError {
  constructor(message = 'Invalid request.', details?: Details, code = 'VALIDATION_ERROR') {
    super(400, code, message, details);
  }
}
export class UnauthorizedError extends DomainError {
  constructor(message = 'Authentication required.', code = 'UNAUTHORIZED', details?: Details) {
    super(401, code, message, details);
  }
}
export class ForbiddenError extends DomainError {
  constructor(message = 'Forbidden.', code = 'FORBIDDEN', details?: Details) {
    super(403, code, message, details);
  }
}
export class NotFoundError extends DomainError {
  constructor(message = 'Resource not found.', code = 'NOT_FOUND', details?: Details) {
    super(404, code, message, details);
  }
}
export class ConflictError extends DomainError {
  constructor(code: string, message: string, details?: Details) {
    super(409, code, message, details);
  }
}
export class ExternalServiceError extends DomainError {
  constructor(code: string, message: string, details?: Details) {
    super(502, code, message, details);
  }
}

const codeByStatus: Record<number, string> = {
  400: 'VALIDATION_ERROR',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  429: 'RATE_LIMITED',
};

// Standard error envelope (reservation-api.md 1.3, backend-architecture.md 5.1).
export function registerErrorHandlers(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError, req, reply) => {
    const send = (status: number, code: string, message: string, details?: Details) =>
      reply.status(status).send({
        error: { code, message, ...(details ? { details } : {}), requestId: req.id },
      });

    if (err instanceof DomainError) {
      return send(err.statusCode, err.code, err.message, err.details);
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      const issues = err.validation.map((v) => ({
        field: v.instancePath.replace(/^\//, '').replaceAll('/', '.') || err.validationContext,
        message: v.message,
      }));
      return send(400, 'VALIDATION_ERROR', 'Invalid request.', { issues });
    }
    const status = err.statusCode ?? 500;
    if (status < 500) {
      return send(status, codeByStatus[status] ?? 'VALIDATION_ERROR', err.message);
    }
    req.log.error({ err: safeErrorLog(err) }, 'unhandled error');
    return send(500, 'INTERNAL_ERROR', 'Internal server error.');
  });

  app.setNotFoundHandler((req, reply) =>
    reply.status(404).send({
      error: { code: 'NOT_FOUND', message: 'Route not found.', requestId: req.id },
    }),
  );
}
