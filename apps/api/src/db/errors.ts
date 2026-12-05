// Typed database failures (E7-3). The `pg` driver's messages can contain values (a duplicate key names the key,
// a failed constraint quotes the row), so nothing of the original message is kept: only the class of failure, the
// SQLSTATE code and the constraint name. The central error handler turns an unavailable or timed-out database into
// `503 storage_unavailable` (retryable, nothing was committed) and everything else into `500 internal_error`.
export class DatabaseError extends Error {
  constructor(
    message: string,
    /** The SQLSTATE or Node error code, when there was one. */
    readonly code: string | undefined,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** The database cannot be reached or refused the connection: nothing was executed. Retryable. */
export class DatabaseUnavailableError extends DatabaseError {}

/** The statement ran longer than its limit and was cancelled. Retryable. */
export class QueryTimeoutError extends DatabaseError {}

/** A constraint rejected the data (class 23). Never retryable; the constraint name is kept. */
export class ConstraintViolationError extends DatabaseError {
  constructor(
    message: string,
    code: string | undefined,
    readonly constraint: string | undefined,
  ) {
    super(message, code);
  }
}

/** The role lacks a privilege (42501): a configuration or migration bug, never the caller's fault. */
export class PermissionDeniedError extends DatabaseError {}

const UNAVAILABLE_NODE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'CONNECTION_TIMEOUT',
]);

/** Turns whatever the driver threw into one of the typed errors above. */
export function toDatabaseError(error: unknown): DatabaseError {
  if (error instanceof DatabaseError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  const text = typeof code === 'string' ? code : undefined;
  const message = (error as { message?: unknown } | null)?.message;
  if (text === '57014')
    return new QueryTimeoutError('The statement timed out', text);
  if (text === '42501')
    return new PermissionDeniedError('Permission denied', text);
  if (text?.startsWith('23')) {
    const constraint = (error as { constraint?: unknown }).constraint;
    return new ConstraintViolationError(
      'A constraint rejected the data',
      text,
      typeof constraint === 'string' ? constraint : undefined,
    );
  }
  if (
    (text !== undefined &&
      (UNAVAILABLE_NODE_CODES.has(text) ||
        text.startsWith('08') || // connection exceptions
        text.startsWith('53') || // insufficient resources (too many connections)
        text === '57P01' || // admin shutdown
        text === '57P02' || // crash shutdown
        text === '57P03')) || // cannot connect now
    // pg reports some pool and socket failures by message only.
    (typeof message === 'string' &&
      /timeout exceeded when trying to connect|Connection terminated|Client has encountered a connection error|pool is draining|Cannot use a pool after calling end/i.test(
        message,
      ))
  ) {
    return new DatabaseUnavailableError('The database is unavailable', text);
  }
  return new DatabaseError('The database reported an error', text);
}
