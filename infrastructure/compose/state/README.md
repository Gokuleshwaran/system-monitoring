# Proxy state

The proxy keeps its certificates and its certificate authority here. It runs as a fixed non-root user (65532), so create
the two directories once, owned by that user, before the first start:

```sh
install -d -o 65532 -g 65532 -m 0700 state/proxy-data state/proxy-config
```

Back up `proxy-data` (it holds the private keys and, in private mode, the authority). Nothing here is committed.
