// The server URL of the agent (E5-4): HTTPS only, nothing but an origin. A URL with credentials, a query or a
// fragment is refused so that no secret can end up in a URL or a log line (CLAUDE.md sections 3 and 8).

export class InvalidServerUrlError extends Error {
  constructor(reason: string) {
    super(`The server URL is not usable: ${reason}.`);
    this.name = 'InvalidServerUrlError';
  }
}

export function parseServerUrl(text: string): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new InvalidServerUrlError('it is not a valid URL');
  }
  if (url.protocol !== 'https:') {
    throw new InvalidServerUrlError('it must use https');
  }
  if (url.username !== '' || url.password !== '') {
    throw new InvalidServerUrlError('it must not contain credentials');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new InvalidServerUrlError('it must not contain a query or fragment');
  }
  if (url.pathname !== '/') {
    throw new InvalidServerUrlError(
      'it must be an origin without a path (a path prefix is not supported)',
    );
  }
  if (url.hostname === '') {
    throw new InvalidServerUrlError('it has no host');
  }
  return url;
}
