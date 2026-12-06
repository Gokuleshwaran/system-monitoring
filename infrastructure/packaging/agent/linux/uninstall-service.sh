#!/bin/sh
# Stops, disables and removes the systemd unit of the agent (E10-4). Does not remove the program, the configuration or
# the state: use uninstall.sh for that. SMD_UNIT_DIR can be set for a test.
set -eu
UNIT_DIR=${SMD_UNIT_DIR:-/etc/systemd/system}
[ "$(id -u)" -eq 0 ] || { echo "Run as root." >&2; exit 1; }
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  systemctl disable --now smd-agent 2>/dev/null || true
fi
rm -rf "$UNIT_DIR/smd-agent.service" "$UNIT_DIR/smd-agent.service.d"
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  systemctl daemon-reload
fi
echo "Removed the smd-agent service."
