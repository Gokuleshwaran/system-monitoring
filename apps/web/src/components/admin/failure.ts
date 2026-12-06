// How an admin action reports a failure (E8-17): what went wrong, and the request id so it can be found in the API log.
import { isApiProblem } from '../../lib/api';

export function failureText(prefix: string, error: unknown): string {
  const id =
    isApiProblem(error) && error.requestId
      ? ` (request id ${error.requestId})`
      : '';
  return `${prefix}: ${error instanceof Error ? error.message : 'unknown error'}${id}`;
}
