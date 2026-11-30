#!/bin/bash
# Fails when a tracked file contains a home-directory path with a real user name in it: /Users/<name>,
# /home/<name> (with or without a slash after the name), or the dashed form -Users-<name>- that Claude Code uses for its temporary directories
# (/private/tmp/claude-<uid>/-Users-<name>-…), which replacing $HOME with ~ does not remove.
# The user name is unknown in CI, so only the shape is checked. Masked examples (<USER>, <名前>, $USER), ~ and
# the names in ALLOWED_NAMES pass. Binary files are searched too. It fails closed: an error while listing or
# reading the tracked files, or any other unexpected failure, exits 2, never 0. Run by the CI workflow (.github/workflows/ci.yml).
# Usage: scripts/check-home-paths.sh   (AP_BUILD_CONTEXT selects another repository root, as for check-vendor.sh)
set -Eeuo pipefail
trap 'exit 2' ERR
# Bytes, not characters: in a UTF-8 locale the bracket expressions below skip invalid UTF-8 (binary files).
export LC_ALL=C
SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AP_ROOT="$(cd "${AP_BUILD_CONTEXT:-$SCRIPT_ROOT}" && pwd)"

# Slash form: any name (non-ASCII, _, . inside) up to the next /, which is left out of the match so that a
# path right after it (/Users/runner/home/<name>) is matched on its own and not hidden by an allowed name, unless its first character starts a masked or
# variable example or a pattern (< $ ~ { * . | ( [ and quotes). Dashed form: Claude Code turns every
# non-alphanumeric character of the path into -, so the name starts with a letter or digit and its end cannot
# be told apart; any name there is rejected and no name is allowed.
SLASH_FIRST='[^][/<>$~{}*.|()[:space:]"'"'"'`]'
# A name ends at a character that no account name holds (: separates passwd fields; the rest delimit paths in
# mounts, lists, URLs and code).
SLASH_REST='[^]/:;,)}>|&=?#[:space:]"'"'"'`]*'
PATTERN="(/Users/|/home/)${SLASH_FIRST}${SLASH_REST}|-Users-[A-Za-z0-9]+"
# Names in the slash form that are not a person: placeholders in examples and fixtures, the GitHub Actions
# macOS runner, and the runner image's own accounts (image/Dockerfile).
ALLOWED_NAMES='user|someone|runner|workflow|coordinator'
# The vendored superpowers is a byte-for-byte copy of a third-party repository (check-vendor.sh rejects
# any edit), and its paths name that project's authors, not ours. The vendored aidd is a byte-for-byte copy
# too: from 0.122.0 its own path-leak tests carry made-up home paths as fixtures (/Users/<name>), it cannot
# be edited here, and the aidd repository runs its own check on them.
EXCLUDED=(':(exclude,top)image/vendor/superpowers' ':(exclude,top)image/vendor/aidd')

fail() {
  echo "check-home-paths: $*" >&2
  exit 2
}

cd "$AP_ROOT"
[ "$(git rev-parse --show-toplevel 2>/dev/null)" = "$(pwd -P)" ] || fail "$AP_ROOT is not the top of a git work tree"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/check-home-paths.XXXXXX")" || fail "no temporary directory"
trap 'rm -rf "$tmp"' EXIT

findings=""
add_finding() { # file line match
  [[ "$3" =~ ^(/Users/|/home/)($ALLOWED_NAMES)$ ]] || findings+="$1:$2:$3"$'\n'
}

# The index, not the work tree, is searched (--cached): a work-tree search silently skips unreadable files
# and skip-worktree files. In CI the two are the same; locally, unstaged edits are not checked. git grep exits
# 1 for no match and above 1 for an error, and a per-file problem that it only reports on stderr is an error
# here too.
rc=0
git grep --cached -z -n -o --text -E "$PATTERN" -- . "${EXCLUDED[@]}" >"$tmp/out" 2>"$tmp/err" || rc=$?
[ "$rc" -le 1 ] && [ ! -s "$tmp/err" ] || fail "git grep failed with exit $rc: $(head -c 500 "$tmp/err")"

# Each record is file NUL line NUL match LF; file names may hold tabs or newlines, a match holds no LF.
while IFS= read -r -d '' file && IFS= read -r -d '' line && IFS= read -r match; do
  add_finding "$file" "$line" "$match"
done <"$tmp/out"

# git grep skips symbolic links even with --cached, so their targets (the blobs) are searched here.
git ls-files -s -z -- . "${EXCLUDED[@]}" >"$tmp/index" || fail "git ls-files failed"
while IFS= read -r -d '' entry; do
  read -r mode oid _ <<<"${entry%%$'\t'*}"
  [ "$mode" = 120000 ] || continue
  git cat-file blob "$oid" >"$tmp/link" || fail "git cat-file failed for ${entry#*$'\t'}"
  rc=0
  grep -noaE "$PATTERN" "$tmp/link" >"$tmp/link-matches" || rc=$?
  [ "$rc" -le 1 ] || fail "grep failed with exit $rc"
  while IFS=: read -r line match; do
    add_finding "${entry#*$'\t'}" "$line" "$match"
  done <"$tmp/link-matches"
done <"$tmp/index"

if [ -n "$findings" ]; then
  echo "check-home-paths: tracked files contain a home-directory path with a user name (file:line:match):" >&2
  printf '%s' "$findings" >&2
  echo "check-home-paths: replace the name with <USER> or the path with ~ or a relative path" >&2
  exit 1
fi
