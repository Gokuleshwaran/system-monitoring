#!/bin/sh
# Lays out the agent on Linux (E10-2). Run as root from the extracted archive. Does not start a service and does not
# enroll. Paths can be overridden for a test with SMD_PREFIX, SMD_CONFIG_DIR, SMD_STATE_DIR and SMD_LOG_DIR.
set -eu

HERE=$(cd "$(dirname "$0")/.." && pwd)
PREFIX=${SMD_PREFIX:-/opt/smd-agent}
CONFIG_DIR=${SMD_CONFIG_DIR:-/etc/smd-agent}
STATE_DIR=${SMD_STATE_DIR:-/var/lib/smd-agent}
LOG_DIR=${SMD_LOG_DIR:-/var/log/smd-agent}
SERVICE_USER=${SMD_SERVICE_USER:-smd-agent}
FORCE=0
[ "${1:-}" = "--force" ] && FORCE=1

[ -f "$HERE/MANIFEST.sha256" ] || { echo "MANIFEST.sha256 is missing: is this an extracted archive?" >&2; exit 1; }
echo "Verifying the files against MANIFEST.sha256 ..."
(cd "$HERE" && sha256sum -c MANIFEST.sha256 --quiet) || { echo "The archive does not match its manifest. Nothing was installed." >&2; exit 1; }

VERSION=$(cat "$HERE/VERSION")
TARGET="$PREFIX/versions/$VERSION"
if [ -e "$TARGET" ] && [ "$FORCE" -ne 1 ]; then
  echo "Version $VERSION is already installed at $TARGET (use --force to replace it)." >&2
  exit 1
fi

mkdir -p "$PREFIX/versions"
rm -rf "$TARGET.new"
mkdir -p "$TARGET.new"
for item in runtime app VERSION NODE_VERSION MANIFEST.sha256; do
  [ -e "$HERE/$item" ] && cp -R "$HERE/$item" "$TARGET.new/"
done
rm -rf "$TARGET"
mv "$TARGET.new" "$TARGET"

# Switch "current" atomically: a rollback is pointing it at the previous version.
ln -sfn "$TARGET" "$PREFIX/current.new"
mv -T "$PREFIX/current.new" "$PREFIX/current"

mkdir -p "$CONFIG_DIR" "$STATE_DIR/queue" "$STATE_DIR/credentials" "$LOG_DIR"
chmod 0750 "$CONFIG_DIR" "$LOG_DIR"
chmod 0700 "$STATE_DIR" "$STATE_DIR/queue" "$STATE_DIR/credentials"
if [ ! -f "$CONFIG_DIR/agent.env" ]; then
  cp "$HERE/agent.env.example" "$CONFIG_DIR/agent.env"
  chmod 0640 "$CONFIG_DIR/agent.env"
fi

# A dedicated service user, created only when running as root. No login shell, no home directory.
if [ "$(id -u)" -eq 0 ]; then
  if ! id "$SERVICE_USER" >/dev/null 2>&1; then
    useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
  fi
  chown -R "$SERVICE_USER":"$SERVICE_USER" "$STATE_DIR" "$LOG_DIR"
  chown root:"$SERVICE_USER" "$CONFIG_DIR" "$CONFIG_DIR/agent.env"
fi

echo "Installed version $VERSION at $TARGET (current -> $TARGET)."
echo "Next: edit $CONFIG_DIR/agent.env, enroll the agent, then install the service."
