// The route registry (E7-2, deny by default). A route exists only if it is declared from a contract, and the
// contract alone decides who may call it: `auth: none` is public, `agent` needs an agent credential,
// `enrollment_token` redeems a token, `session` needs a dashboard user whose role is in the contract's `roles`
// (viewer when viewers may call it, admin otherwise). Mounting an app throws when a declared route has no guard
// implementation, so a route can never be served unguarded by omission. Tests list every registered route.
import type { EndpointContract } from '@smd/api-contracts';
import type { Express, RequestHandler } from 'express';
import { jsonBody } from './body.js';
import { sendApiError } from './errors.js';

export const GUARD_NAMES = [
  'public',
  'agent',
  'enrollment',
  'viewer',
  'admin',
] as const;
export type GuardName = (typeof GUARD_NAMES)[number];
export type Guards = Partial<Record<GuardName, RequestHandler>>;

export interface RouteDefinition {
  readonly contract: EndpointContract;
  readonly handler: RequestHandler;
  /** Read a JSON body of at most this many bytes (default 1 MiB), after the guard has run. */
  readonly body?: { readonly limitBytes?: number };
}

export interface RouteInfo {
  readonly id: string;
  readonly method: string;
  readonly path: string;
  readonly guard: GuardName;
}

export function defineRoute(definition: RouteDefinition): RouteDefinition {
  return definition;
}

/** The guard a contract implies. */
export function guardFor(contract: EndpointContract): GuardName {
  switch (contract.auth) {
    case 'none':
      return 'public';
    case 'agent':
      return 'agent';
    case 'enrollment_token':
      return 'enrollment';
    case 'session':
      return contract.roles.includes('viewer') ? 'viewer' : 'admin';
  }
}

/** `/api/v1/machines/{ip}` becomes `/api/v1/machines/:ip`. */
export function expressPath(contractPath: string): string {
  return contractPath.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, ':$1');
}

export interface MountOptions {
  readonly guards: Guards;
  /** Applied to every route a browser may call (not the agent routes), and to their preflight requests. */
  readonly cors?: RequestHandler;
}

export class RouteRegistry {
  private readonly routes: RouteDefinition[] = [];

  add(definition: RouteDefinition): this {
    const { method, path } = definition.contract;
    if (
      this.routes.some(
        (route) =>
          route.contract.method === method && route.contract.path === path,
      )
    ) {
      throw new Error(`Route ${method} ${path} is registered twice`);
    }
    this.routes.push(definition);
    return this;
  }

  list(): RouteInfo[] {
    return this.routes.map(({ contract }) => ({
      id: contract.id,
      method: contract.method,
      path: contract.path,
      guard: guardFor(contract),
    }));
  }

  /** Registers every route on the app. Throws when a route's guard has no implementation. */
  mount(app: Express, options: MountOptions): void {
    for (const route of this.routes) {
      const guard = guardFor(route.contract);
      if (options.guards[guard] === undefined) {
        throw new Error(
          `Route ${route.contract.method} ${route.contract.path} needs the "${guard}" guard, which is not configured`,
        );
      }
    }

    const methodsByPath = new Map<string, Set<string>>();
    const browserPaths = new Set<string>();
    for (const route of this.routes) {
      const { contract } = route;
      const guardName = guardFor(contract);
      const path = expressPath(contract.path);
      const chain: RequestHandler[] = [];
      const browserFacing = contract.auth !== 'agent';
      if (browserFacing && options.cors !== undefined) chain.push(options.cors);
      chain.push(options.guards[guardName] as RequestHandler);
      if (route.body !== undefined) {
        chain.push(...jsonBody(route.body.limitBytes));
      }
      chain.push(route.handler);
      app[contract.method.toLowerCase() as 'get'](path, ...chain);

      const methods = methodsByPath.get(path) ?? new Set<string>();
      methods.add(contract.method);
      methodsByPath.set(path, methods);
      if (browserFacing) browserPaths.add(path);
    }

    for (const [path, methods] of methodsByPath) {
      const allow = [...methods, ...(methods.has('GET') ? ['HEAD'] : [])];
      if (browserPaths.has(path) && options.cors !== undefined) {
        app.options(path, options.cors);
        allow.push('OPTIONS');
      }
      app.all(path, (req, res) => {
        sendApiError(
          req,
          res,
          'method_not_allowed',
          {},
          { Allow: allow.join(', ') },
        );
      });
    }
  }
}
