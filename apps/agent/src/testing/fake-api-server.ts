// The fake API on a real HTTPS socket (E5-11), for the scenarios that must go through the real transport: the
// same `FakeApi` decides every answer (validation, duplicate detection by batch id, scripted failures), this
// file only puts it on the wire. A dropped request destroys the socket, a hung one is never answered.
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import type { FakeApi } from './fake-api.js';
import { createSelfSignedCertificate } from './self-signed-cert.js';

export interface FakeApiServer {
  readonly url: string;
  /** The certificate to trust. */
  readonly certPem: string;
  close(): Promise<void>;
}

export async function startFakeApiServer(api: FakeApi): Promise<FakeApiServer> {
  const cert = createSelfSignedCertificate();
  let sequence = 0;
  const server = https.createServer(
    { key: cert.keyPem, cert: cert.certPem },
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        sequence += 1;
        const requestId = String(
          req.headers['x-request-id'] ?? `srv-${sequence}`,
        );
        const answer = api.respondRaw(
          req.url ?? '/',
          Buffer.concat(chunks).toString(),
          requestId,
        );
        switch (answer.kind) {
          case 'drop':
            req.socket.destroy();
            return;
          case 'hang':
            return;
          case 'response':
            res.writeHead(answer.status, {
              'Content-Type': 'application/json',
              ...(answer.retryAfter === undefined
                ? {}
                : { 'Retry-After': answer.retryAfter }),
            });
            res.end(answer.text);
        }
      });
    },
  );
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  return {
    url: `https://127.0.0.1:${(server.address() as AddressInfo).port}`,
    certPem: cert.certPem,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
