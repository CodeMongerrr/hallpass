// Shared error types. Throw these; the Hono onError and the queue consumers map them.
// `retryable` decides msg.retry() vs mark failed + ack in queue consumers.

export abstract class AppError extends Error {
  abstract readonly status: number;
  abstract readonly code: string;
  readonly retryable: boolean = false;
  constructor(message: string, readonly detail?: Record<string, unknown>) {
    super(message);
    this.name = new.target.name;
  }
  /** Fields safe to show the caller, added to the problem body. Detail stays server-side. */
  readonly extra?: Record<string, unknown>;
}

export class ValidationError extends AppError { readonly status = 400; readonly code = "validation"; }
export class AuthError extends AppError { readonly status = 401; readonly code = "unauthenticated"; }
export class ForbiddenError extends AppError { readonly status = 403; readonly code = "forbidden"; }
export class NotFoundError extends AppError { readonly status = 404; readonly code = "not_found"; }
export class ConflictError extends AppError { readonly status = 409; readonly code = "conflict"; }
/** The audience a teacher previewed no longer matches what the targets resolve to. */
export class AudienceChanged extends AppError {
  readonly status = 409; readonly code = "audience_changed";
  constructor(readonly extra: { before: string; after: Record<string, unknown> }) { super("The audience changed since the preview"); }
}
export class RateLimited extends AppError {
  readonly status = 429; readonly code = "rate_limited"; override readonly retryable = true;
  constructor(message: string, readonly retryAfterSec?: number) { super(message, { retryAfterSec }); }
}
// Model key missing, rejected or out of credit: a config problem, so never retried.
export class ModelNotConfigured extends AppError { readonly status = 503; readonly code = "model_not_configured"; }
export class UpstreamError extends AppError {
  readonly status = 502; readonly code = "upstream"; override readonly retryable = true;
}

// RFC 9457 problem body. Never includes stack traces or personal data.
export function toProblem(err: unknown, correlationId: string) {
  if (err instanceof AppError) {
    return { status: err.status, body: { ...err.extra, type: `about:blank#${err.code}`, title: err.message, status: err.status, code: err.code, correlationId } };
  }
  return { status: 500, body: { type: "about:blank#internal", title: "Something went wrong", status: 500, code: "internal", correlationId } };
}

// Unknown errors (network blips, D1 busy) are treated as retryable; typed errors say for themselves.
export const isRetryable = (err: unknown) => (err instanceof AppError ? err.retryable : true);
