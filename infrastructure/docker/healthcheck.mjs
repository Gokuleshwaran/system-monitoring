// The container health check (E10-7, E10-8). The runtime images have no shell and no curl, so the check is a
// Node script: `node healthcheck.mjs <url>` exits 0 when the URL answers 200 within 4 seconds, 1 otherwise.
// It prints nothing about the response; only the exit code matters to Docker.
const url = process.argv[2];
if (!url || !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(url)) {
  process.stderr.write(
    'usage: healthcheck.mjs http://127.0.0.1:<port>/<path>\n',
  );
  process.exit(2);
}

try {
  const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
  process.exit(response.status === 200 ? 0 : 1);
} catch {
  process.exit(1);
}
