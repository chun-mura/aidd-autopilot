#!/bin/bash
# Render the launchd template and (re)load the watcher agent.
set -euo pipefail

AP_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AP_HOME="${AP_HOME:-$HOME/.aidd-autopilot}"
PLIST="$HOME/Library/LaunchAgents/com.aidd-autopilot.watcher.plist"

mkdir -p "$AP_HOME" "$HOME/Library/LaunchAgents"
AP_ROOT="$AP_ROOT" AP_HOME="$AP_HOME" python3 -c '
import os, sys
tpl = sys.stdin.read()
tpl = tpl.replace("__AP_ROOT__", os.environ["AP_ROOT"]).replace("__AP_HOME__", os.environ["AP_HOME"])
sys.stdout.write(tpl)
' < "$AP_ROOT/launchd/com.aidd-autopilot.watcher.plist.template" > "$PLIST"

launchctl unload "$PLIST" 2>/dev/null || true
launchctl load "$PLIST"
echo "watcher installed: polls every 60s. logs: $AP_HOME/watcher.{out,err}.log"
