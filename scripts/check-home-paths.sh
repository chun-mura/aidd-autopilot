#!/bin/bash
# Fails when a tracked file contains a home-directory path with a real user name in it: /Users/<name>/,
# /home/<name>/, or the dashed form -Users-<name>- that Claude Code uses for its temporary directories
# (/private/tmp/claude-<uid>/-Users-<name>-…), which replacing $HOME with ~ does not remove.
# The user name is unknown in CI, so only the shape is checked. Masked examples (<USER>, <名前>), ~ and the
# generic names in ALLOWED_NAMES pass. Run by the CI workflow (.github/workflows/ci.yml).
# Usage: scripts/check-home-paths.sh   (AP_BUILD_CONTEXT selects another repository root, as for check-vendor.sh)
set -euo pipefail
SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AP_ROOT="$(cd "${AP_BUILD_CONTEXT:-$SCRIPT_ROOT}" && pwd)"

PATTERN='(/Users/|/home/)[A-Za-z0-9][A-Za-z0-9._-]*/|-Users-[A-Za-z0-9]+-'
# Names that are not a person: placeholders in examples and fixtures, the GitHub Actions macOS runner, and
# the runner image's own accounts (image/Dockerfile).
ALLOWED_NAMES='user|someone|runner|workflow|coordinator'
# The vendored superpowers is a byte-for-byte copy of a third-party repository (check-vendor.sh rejects
# any edit), and its paths name that project's authors, not ours.
EXCLUDED=(':(exclude)image/vendor/superpowers')

cd "$AP_ROOT"
findings="$(git ls-files -z -- . "${EXCLUDED[@]}" |
  xargs -0 grep -noIE "$PATTERN" -- 2>/dev/null |
  grep -vE ":(/Users/|/home/)($ALLOWED_NAMES)/\$|:-Users-($ALLOWED_NAMES)-\$" || true)"

if [ -n "$findings" ]; then
  echo "check-home-paths: tracked files contain a home-directory path with a user name (file:line:match):" >&2
  echo "$findings" >&2
  echo "check-home-paths: replace the name with <USER> or the path with ~ or a relative path" >&2
  exit 1
fi
