import type { ErrorCode } from './types.ts';

// HTTP status for every engine error code; the API answers `{ error, code }` with this status.
export const HTTP_STATUS: Readonly<Record<ErrorCode, number>> = Object.freeze({
  busy: 409,
  bootstrap_unresolved: 409,
  stale_report: 409,
  not_found: 404,
  expired: 410,
  bad_request: 400,
  conflict: 409,
  budget_exhausted: 409,
  unavailable: 503,
});

// Expected, user-facing failure. The message must be technical and content-free:
// never put message text, codes, tokens or keys into it.
export class EngineError extends Error {
  readonly code: ErrorCode;
  readonly http: number;

  constructor(code: ErrorCode, message: string = code) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
    this.http = HTTP_STATUS[code];
  }
}

export function isEngineError(e: unknown, code?: ErrorCode): e is EngineError {
  return e instanceof EngineError && (code === undefined || e.code === code);
}
