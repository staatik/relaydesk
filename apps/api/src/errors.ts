export class AppError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
  }
}

export function fail(status: number, message: string, code?: string): never {
  const defaultCodes: Record<number, string> = {
    400: 'BAD_REQUEST',
    401: 'UNAUTHORIZED',
    403: 'FORBIDDEN',
    404: 'NOT_FOUND',
    409: 'CONFLICT',
    413: 'PAYLOAD_TOO_LARGE',
    422: 'UNPROCESSABLE_ENTITY',
    429: 'RATE_LIMITED',
    502: 'INTEGRITY_ERROR',
    503: 'SERVICE_UNAVAILABLE',
  };
  throw new AppError(status, code || defaultCodes[status] || 'ERROR', message);
}

export function cleanText(value: unknown, max: number, label = 'field'): string {
  if (typeof value !== 'string') {
    fail(400, `Expected ${label} to be text.`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) {
    fail(400, `A required ${label} is empty or exceeds ${max} characters.`);
  }
  return trimmed;
}
