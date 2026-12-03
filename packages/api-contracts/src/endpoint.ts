import type { AuthKind, HttpMethod, UserRole } from '@smd/shared-types';
import type { z } from 'zod';

/**
 * The definition of one endpoint (docs/api/contracts.md section 3). The request and response schemas are
 * the single source of truth: types are inferred from them with `z.infer`, never written a second time.
 */
export interface EndpointContract<
  Req extends z.ZodType | undefined = z.ZodType | undefined,
  Res extends z.ZodType = z.ZodType,
> {
  /** The identifier used in the design document, for example `H1` or `A3`. */
  readonly id: string;
  readonly method: HttpMethod;
  /** Full path under the versioned base, with `{param}` placeholders. */
  readonly path: string;
  readonly auth: AuthKind;
  /** Dashboard roles that may call it. Empty for agent and public endpoints. */
  readonly roles: readonly UserRole[];
  readonly request?: Req;
  readonly response: Res;
}

/** Identity helper that keeps the literal types of a contract definition. */
export function defineEndpoint<
  const Res extends z.ZodType,
  const Req extends z.ZodType | undefined = undefined,
>(contract: EndpointContract<Req, Res>): EndpointContract<Req, Res> {
  return contract;
}
