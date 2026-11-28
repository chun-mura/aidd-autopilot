#!/bin/bash
# Render the launchd template and (re)load the watcher agent.
set -euo pipefail

AP_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AP_HOME="${AP_HOME:-$HOME/.aidd-autopilot}"
PLIST="$HOME/Library/LaunchAgents/com.aidd-autopilot.watcher.plist"
NODE_BIN="$(command -v node || true)"

# launchd starts the watcher without a login shell's PATH, so the PATH this installer
# runs with is rendered into the plist. Relative entries would resolve against launchd's cwd.
if [[ -z "${PATH:-}" ]]; then
  echo "PATH must be set to render the launchd environment" >&2
  exit 1
fi
if [[ "$NODE_BIN" != /* ]]; then
  echo "node must resolve to an absolute path for launchd" >&2
  exit 1
fi
AP_PATH="$PATH"
AP_PATH="$AP_PATH" python3 -c '
import os, sys
entries = os.environ["AP_PATH"].split(":")
if any(not entry.startswith("/") for entry in entries):
    sys.exit("PATH must contain only absolute directories")
'

"$AP_ROOT/node_modules/.bin/esbuild" "$AP_ROOT/apps/controller/src/main.ts" \
  --bundle --platform=node --format=esm --outfile="$AP_ROOT/apps/controller/dist/main.js"

mkdir -p "$AP_HOME" "$HOME/Library/LaunchAgents"
AP_ROOT="$AP_ROOT" AP_HOME="$AP_HOME" NODE_BIN="$NODE_BIN" AP_PATH="$AP_PATH" python3 -c '
import os, sys
from xml.sax.saxutils import escape
tpl = sys.stdin.read()
tpl = tpl.replace("__AP_ROOT__", os.environ["AP_ROOT"]).replace("__AP_HOME__", os.environ["AP_HOME"]).replace("__NODE__", os.environ["NODE_BIN"])
tpl = tpl.replace("__PATH__", escape(os.environ["AP_PATH"]))
sys.stdout.write(tpl)
' < "$AP_ROOT/launchd/com.aidd-autopilot.watcher.plist.template" > "$PLIST"

launchctl unload "$PLIST" 2>/dev/null || true
launchctl load "$PLIST"
echo "watcher installed: polls every 60s. logs: $AP_HOME/watcher.{out,err}.log"
