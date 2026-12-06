# Certificates (private mode only)

Put `server.crt` and `server.key` here only if you use option B of `../Caddyfile.private` (certificate files you provide).
They are mounted read-only into the proxy. Nothing in this directory is committed. The key must be readable by the
proxy's user (uid 65532) and nobody else.
