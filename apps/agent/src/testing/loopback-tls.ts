// Test helper: detects whether TLS to 127.0.0.1 is intercepted by security software (some antivirus "web
// shields" re-sign even loopback traffic with their own root). On such a machine no local TLS test can pass,
// so the TLS tests skip there with a warning; CI is clean and always runs them.
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { createSelfSignedCertificate } from './self-signed-cert.js';

export async function loopbackTlsIsIntercepted(): Promise<boolean> {
  const probe = createSelfSignedCertificate();
  const server = https.createServer({ key: probe.keyPem, cert: probe.certPem });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  const port = (server.address() as AddressInfo).port;
  try {
    return await new Promise<boolean>((resolve) => {
      const socket = tls.connect(
        { host: '127.0.0.1', port, rejectUnauthorized: false },
        () => {
          const seen = socket.getPeerCertificate().raw;
          socket.destroy();
          resolve(
            seen === undefined ||
              !seen.equals(new X509Certificate(probe.certPem).raw),
          );
        },
      );
      socket.on('error', () => resolve(true));
    });
  } finally {
    server.close();
  }
}
