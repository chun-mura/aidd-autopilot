#!/bin/bash
# Fails when a tracked file contains a home-directory path with a real user name in it: /Users/<name>/,
# /home/<name>/, or the dashed form -Users-<name>- that Claude Code uses for its temporary directories
# (/private/tmp/claude-<uid>/-Users-<name>-…), which replacing $HOME with ~ does not remove.
# The user name is unknown in CI, so only the shape is checked. Masked examples (<USER>, <名前>, $USER), ~ and
# the names in ALLOWED_NAMES pass. Binary files are searched too. It fails closed: an error while listing or
# reading the tracked files exits 2, never 0. Run by the CI workflow (.github/workflows/ci.yml).
# Usage: scripts/check-home-paths.sh   (AP_BUILD_CONTEXT selects another repository root, as for check-vendor.sh)
set -euo pipefail
SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AP_ROOT="$(cd "${AP_BUILD_CONTEXT:-$SCRIPT_ROOT}" && pwd)"

# Slash form: any name (non-ASCII, _, . inside) up to the next /, unless its first character starts a masked or
# variable example or a pattern (< $ ~ { * . | ( [ and quotes). Dashed form: Claude Code turns every
# non-alphanumeric character of the path into -, so the name starts with a letter or digit and its end cannot
# be told apart; any name there is rejected and no name is allowed.
SLASH_FIRST='[^][/<>$~{}*.|()[:space:]"'"'"'`]'
SLASH_REST='[^/[:space:]"'"'"'`]*'
PATTERN="(/Users/|/home/)${SLASH_FIRST}${SLASH_REST}/|-Users-[A-Za-z0-9]+"
# Names in the slash form that are not a person: placeholders in examples and fixtures, the GitHub Actions
# macOS runner, and the runner image's own accounts (image/Dockerfile).
ALLOWED_NAMES='user|someone|runner|workflow|coordinator'
# The vendored superpowers is a byte-for-byte copy of a third-party repository (check-vendor.sh rejects
# any edit), and its paths name that project's authors, not ours.
EXCLUDED=(':(exclude,top)image/vendor/superpowers')

fail() {
  echo "check-home-paths: $*" >&2
  exit 2
}

cd "$AP_ROOT"
[ "$(git rev-parse --show-toplevel 2>/dev/null)" = "$(pwd -P)" ] || fail "$AP_ROOT is not the top of a git work tree"
# git grep skips a tracked file that is missing from the work tree, so a missing file is an error here.
missing="$(git ls-files --deleted -- . "${EXCLUDED[@]}")" || fail "git ls-files failed"
[ -z "$missing" ] || fail "tracked files are missing from the work tree: $missing"

# git grep exits 1 for no match and above 1 for an error. -z separates file, line and match with NUL.
rc=0
matches="$(git grep -z -n -o --text -E "$PATTERN" -- . "${EXCLUDED[@]}" | tr '\0\n' '\t\n')" || rc=$?
[ "$rc" -le 1 ] || fail "git grep failed with exit $rc"

findings=""
while IFS=$'\t' read -r file line match; do
  [ -n "$file" ] || continue
  if [[ "$match" =~ ^(/Users/|/home/)($ALLOWED_NAMES)/$ ]]; then
    continue
  fi
  findings+="$file:$line:$match"$'\n'
done <<<"$matches"

if [ -n "$findings" ]; then
  echo "check-home-paths: tracked files contain a home-directory path with a user name (file:line:match):" >&2
  printf '%s' "$findings" >&2
  echo "check-home-paths: replace the name with <USER> or the path with ~ or a relative path" >&2
  exit 1
fi
