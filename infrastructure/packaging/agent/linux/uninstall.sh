#!/bin/sh
# Removes the agent program on Linux (E10-2). Keeps the configuration, the queue and the credential unless --purge.
set -eu

PREFIX=${SMD_PREFIX:-/opt/smd-agent}
CONFIG_DIR=${SMD_CONFIG_DIR:-/etc/smd-agent}
STATE_DIR=${SMD_STATE_DIR:-/var/lib/smd-agent}
LOG_DIR=${SMD_LOG_DIR:-/var/log/smd-agent}
PURGE=0
[ "${1:-}" = "--purge" ] && PURGE=1

if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet smd-agent 2>/dev/null; then
  echo "The smd-agent service is running. Stop it first: systemctl stop smd-agent" >&2
  exit 1
fi

rm -rf "$PREFIX"
if [ "$PURGE" -eq 1 ]; then
  rm -rf "$CONFIG_DIR" "$STATE_DIR" "$LOG_DIR"
  echo "Removed the program, the configuration, the queue, the credential and the logs."
else
  echo "Removed the program. Kept $CONFIG_DIR, $STATE_DIR and $LOG_DIR (use --purge to remove them)."
fi
