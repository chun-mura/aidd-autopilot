#!/bin/bash
# Render the launchd template and (re)load the watcher agent.
set -euo pipefail

AP_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AP_HOME="${AP_HOME:-$HOME/.aidd-autopilot}"
PLIST="$HOME/Library/LaunchAgents/com.aidd-autopilot.watcher.plist"

mkdir -p "$AP_HOME" "$HOME/Library/LaunchAgents"
sed -e "s|__AP_ROOT__|$AP_ROOT|g" -e "s|__AP_HOME__|$AP_HOME|g" \
  "$AP_ROOT/launchd/com.aidd-autopilot.watcher.plist.template" > "$PLIST"

launchctl unload "$PLIST" 2>/dev/null || true
launchctl load "$PLIST"
echo "watcher installed: polls every 60s. logs: $AP_HOME/watcher.{out,err}.log"
