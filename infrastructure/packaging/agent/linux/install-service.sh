#!/bin/sh
# Installs and starts the agent as a systemd service (E10-4). Run as root after install.sh.
#   install-service.sh [--enroll-token-file FILE] [--credential-file FILE] [--no-start]
#
#   --enroll-token-file FILE  enroll this machine first. FILE holds the one-time enrollment token (never a command-line
#                             value). It is copied to a private temporary file for the service user and removed.
#   --credential-file FILE    deliver an existing credential read-only through systemd (LoadCredential) instead of the
#                             one the agent writes itself. A read-only credential cannot be rotated by the agent.
#   --no-start                install and enable, do not start.
# SMD_PREFIX, SMD_CONFIG_DIR and SMD_UNIT_DIR can be set for a test.
set -eu

PREFIX=${SMD_PREFIX:-/opt/smd-agent}
CONFIG_DIR=${SMD_CONFIG_DIR:-/etc/smd-agent}
UNIT_DIR=${SMD_UNIT_DIR:-/etc/systemd/system}
SERVICE_USER=${SMD_SERVICE_USER:-smd-agent}
HERE=$(cd "$(dirname "$0")" && pwd)

TOKEN_FILE=
CREDENTIAL_FILE=
START=1
while [ $# -gt 0 ]; do
  case "$1" in
    --enroll-token-file) TOKEN_FILE=${2:?--enroll-token-file needs a file}; shift 2 ;;
    --credential-file) CREDENTIAL_FILE=${2:?--credential-file needs a file}; shift 2 ;;
    --no-start) START=0; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

[ "$(id -u)" -eq 0 ] || { echo "Run as root." >&2; exit 1; }
[ -x "$PREFIX/current/runtime/node" ] || { echo "The agent is not installed under $PREFIX (run install.sh first)." >&2; exit 1; }
id "$SERVICE_USER" >/dev/null 2>&1 || { echo "The service user $SERVICE_USER does not exist (install.sh creates it)." >&2; exit 1; }
[ -f "$CONFIG_DIR/agent.env" ] || { echo "$CONFIG_DIR/agent.env is missing." >&2; exit 1; }

# Enrollment, as the service user so the credential is written where the service will read it.
if [ -n "$TOKEN_FILE" ]; then
  [ -f "$TOKEN_FILE" ] || { echo "The token file $TOKEN_FILE does not exist." >&2; exit 1; }
  TMP_TOKEN=$(mktemp)
  trap 'rm -f "$TMP_TOKEN"' EXIT
  install -o "$SERVICE_USER" -g "$SERVICE_USER" -m 0600 "$TOKEN_FILE" "$TMP_TOKEN"
  mkdir -p /var/lib/smd-agent/queue /var/lib/smd-agent/credentials
  chown -R "$SERVICE_USER":"$SERVICE_USER" /var/lib/smd-agent
  chmod 0700 /var/lib/smd-agent /var/lib/smd-agent/queue /var/lib/smd-agent/credentials
  echo "Enrolling ..."
  (
    set -a
    # shellcheck disable=SC1091
    . "$CONFIG_DIR/agent.env"
    set +a
    exec runuser -u "$SERVICE_USER" -- "$PREFIX/current/runtime/node" "$PREFIX/current/app/dist/index.js" enroll --token-file "$TMP_TOKEN"
  ) || { echo "Enrollment failed. The service was not started." >&2; exit 1; }
  rm -f "$TMP_TOKEN"
  trap - EXIT
fi

# The unit. A prefix other than the default is written into the paths.
sed -e "s#/opt/smd-agent/current#$PREFIX/current#g" -e "s#/etc/smd-agent/agent.env#$CONFIG_DIR/agent.env#" \
  "$HERE/smd-agent.service" > "$UNIT_DIR/smd-agent.service"
chmod 0644 "$UNIT_DIR/smd-agent.service"

if [ -n "$CREDENTIAL_FILE" ]; then
  [ -f "$CREDENTIAL_FILE" ] || { echo "The credential file $CREDENTIAL_FILE does not exist." >&2; exit 1; }
  mkdir -p "$UNIT_DIR/smd-agent.service.d"
  printf '[Service]\nLoadCredential=smd-agent-credential:%s\n' "$CREDENTIAL_FILE" > "$UNIT_DIR/smd-agent.service.d/credential.conf"
  chmod 0644 "$UNIT_DIR/smd-agent.service.d/credential.conf"
fi

if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  systemctl daemon-reload
  if [ "$START" -eq 1 ]; then
    systemctl enable --now smd-agent
    echo "The smd-agent service is enabled and started. Logs: journalctl -u smd-agent"
  else
    systemctl enable smd-agent
    echo "The smd-agent service is enabled (not started). Start it with: systemctl start smd-agent"
  fi
else
  echo "systemd is not running here; the unit was written to $UNIT_DIR but not enabled." >&2
fi
