// Validation of what a CALLER sent (E7-2). `parseInput` wraps a schema failure in `RequestValidationError`, which
// the central handler answers as `400 validation_failed` with field paths and no values. A plain ZodError (for
// example a response that fails its own contract) is OUR bug and is answered as `500 internal_error`: the caller
// is never blamed for it.
import type { z } from 'zod';
import { ZodError } from 'zod';

export class RequestValidationError extends Error {
  constructor(readonly issues: ZodError) {
    super('The request is not valid');
    this.name = 'RequestValidationError';
  }
}

/** Parses a body, a query or path parameters from a caller. Throws `RequestValidationError`. */
export function parseInput<S extends z.ZodType>(
  schema: S,
  value: unknown,
): z.output<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new RequestValidationError(result.error);
}

export { ZodError };
