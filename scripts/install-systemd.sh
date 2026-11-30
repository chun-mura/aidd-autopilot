#!/bin/bash
# Render the systemd user service template and enable the watcher timer (Linux counterpart of install-launchd.sh).
set -euo pipefail

AP_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AP_HOME="${AP_HOME:-$HOME/.aidd-autopilot}"
UNIT_DIRECTORY="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
NODE_BIN="$(command -v node || true)"

# systemd starts the watcher without a login shell's PATH, so the PATH this installer runs with is
# rendered into the unit. Relative entries would resolve against the unit's working directory.
if [[ -z "${PATH:-}" ]]; then
  echo "PATH must be set to render the systemd environment" >&2
  exit 1
fi
if [[ "$NODE_BIN" != /* ]]; then
  echo "node must resolve to an absolute path for systemd" >&2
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

mkdir -p "$AP_HOME" "$UNIT_DIRECTORY"
# The single-quoted Python source contains a literal $ for systemd, not a shell expansion.
# shellcheck disable=SC2016
AP_ROOT="$AP_ROOT" NODE_BIN="$NODE_BIN" AP_PATH="$AP_PATH" UNIT_DIRECTORY="$UNIT_DIRECTORY" python3 -c '
import os, sys
from pathlib import Path

def quote(value):
    # ExecStart word: double-quoted, with % doubled (specifiers), \ and " escaped, and $ doubled because
    # command lines expand $VAR. Environment= does not expand $, so escape() leaves it alone there.
    if "\n" in value:
        sys.exit("unit values must not contain newlines")
    return "\"" + escape(value).replace("$", "$$") + "\""

def escape(value):
    return value.replace("%", "%%").replace("\\", "\\\\").replace("\"", "\\\"")

root = os.environ["AP_ROOT"]
exec_start = " ".join(quote(part) for part in [os.environ["NODE_BIN"], f"{root}/apps/controller/dist/main.js", "tick"])
template = Path(root, "systemd", "aidd-autopilot-watcher.service.template").read_text()
rendered = template.replace("__EXEC_START__", exec_start).replace("__PATH__", escape(os.environ["AP_PATH"]))
Path(os.environ["UNIT_DIRECTORY"], "aidd-autopilot-watcher.service").write_text(rendered)
'

install -m 0644 "$AP_ROOT/systemd/aidd-autopilot-watcher.timer" "$UNIT_DIRECTORY/aidd-autopilot-watcher.timer"

systemctl --user daemon-reload
systemctl --user enable --now aidd-autopilot-watcher.timer
systemctl --user restart aidd-autopilot-watcher.timer

echo "watcher installed: polls every 60s. logs: journalctl --user -u aidd-autopilot-watcher.service"
account="$(id -un)"
if [[ "$(loginctl show-user "$account" -p Linger --value 2>/dev/null || true)" != "yes" ]]; then
  echo "note: the timer runs only while you are logged in. For a headless host, run: sudo loginctl enable-linger $account" >&2
fi
