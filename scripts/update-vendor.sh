#!/bin/bash
# Raises one vendored plugin pin to a full commit SHA.
# Usage: scripts/update-vendor.sh <name> <40-hex commit>
#
# The repository is the one recorded in image/vendor/LOCK.json for <name>; it cannot be overridden
# here. The commit is exported as raw blobs into a scratch directory, and its Git tree is recomputed
# with the same hashing that scripts/build-image.sh uses. The export must also survive the repository's
# .gitignore, because an ignored file would be missing from the commit. Only then is the new state
# staged next to the old one and swapped in with same-filesystem renames, LOCK.json last. If anything
# fails, or the process gets INT or TERM, the previous files are renamed back. A process that is killed
# without a trap can leave a mixed state; README "プラグインの pin を上げる" describes the recovery.
set -euo pipefail
SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/lib/vendor.sh
source "$SCRIPT_ROOT/scripts/lib/vendor.sh"
AP_ROOT="$(cd "${AP_BUILD_CONTEXT:-$SCRIPT_ROOT}" && pwd)"
VENDOR_ROOT="$AP_ROOT/image/vendor"
LOCK_PATH="$VENDOR_ROOT/LOCK.json"

fail() {
  echo "update-vendor: $*" >&2
  exit 1
}

[ "$#" -eq 2 ] || fail "usage: scripts/update-vendor.sh <name> <40-hex commit>"
name="$1"
commit="$2"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || fail "commit must be a full 40-character lowercase SHA: $commit"
[ -f "$LOCK_PATH" ] || fail "missing $LOCK_PATH"
vendor_check_lock "$LOCK_PATH" || fail "LOCK.json does not pass the schema check"

entry="$(jq -r --arg name "$name" \
  '.sources[] | select(.name == $name) | [.repository, .directory, .commit, .version, .commit_object] | @tsv' \
  "$LOCK_PATH")"
[ -n "$entry" ] || fail "no source named $name in LOCK.json"
IFS=$'\t' read -r repository directory old_commit old_version commit_object <<< "$entry"
vendor_path="$VENDOR_ROOT/$directory"
commit_path="$VENDOR_ROOT/$commit_object"

work="$(mktemp -d "${TMPDIR:-/tmp}/aidd-update-vendor.XXXXXX")"
# Staging lives inside image/ so that the final renames stay on one filesystem. The Dockerfile copies
# only image/vendor, so a leftover here cannot reach the image.
stage_root="$AP_ROOT/image/.update-vendor.$$"
swap_started=0
swap_done=0

restore_previous() {
  local previous="$stage_root/previous"
  # An item is restored only if it was moved out; an item not yet moved is still in place.
  if [ -e "$previous/vendor" ]; then
    rm -rf "$vendor_path"
    mv "$previous/vendor" "$vendor_path"
  fi
  if [ -e "$previous/commit" ]; then
    rm -f "$commit_path"
    mv "$previous/commit" "$commit_path"
  fi
  if [ -e "$previous/LOCK.json" ]; then
    rm -f "$LOCK_PATH"
    mv "$previous/LOCK.json" "$LOCK_PATH"
  fi
}

cleanup() {
  local status=$?
  if [ "$swap_started" = 1 ] && [ "$swap_done" = 0 ]; then
    if restore_previous; then
      echo "update-vendor: the previous $name vendor state was restored" >&2
    else
      echo "update-vendor: restore failed; see README recovery for image/vendor" >&2
    fi
  fi
  rm -rf "$work" "$stage_root"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

git clone -q --no-checkout -- "$repository" "$work/source" || fail "clone failed: $repository"
git -C "$work/source" cat-file -e "$commit^{commit}" 2>/dev/null \
  || fail "commit $commit is not in $repository"
new_tree="$(git -C "$work/source" rev-parse --verify "$commit^{tree}")"

# Export the exact blobs. The index comes from the commit, and the attribute source is the empty
# tree, so no eol, filter or ident rule from the commit or the clone rewrites the bytes. A rewrite
# would make the export differ from the commit's tree, which the check below rejects.
export_path="$work/export"
mkdir "$export_path"
empty_tree="$(git -C "$work/source" hash-object -t tree -w /dev/null)"
GIT_INDEX_FILE="$work/index" git -C "$work/source" read-tree "$commit"
GIT_INDEX_FILE="$work/index" GIT_ATTR_SOURCE="$empty_tree" git -C "$work/source" \
  -c core.autocrlf=false -c core.attributesfile=/dev/null \
  checkout-index --all --prefix="$export_path/"

actual_tree="$(vendor_git_tree "$export_path")"
[ "$actual_tree" = "$new_tree" ] \
  || fail "exported files do not hash to the commit's tree; a filter or line-ending rule changed the bytes"

manifest="$export_path/.claude-plugin/plugin.json"
[ -f "$manifest" ] || fail "exported tree has no .claude-plugin/plugin.json"
[ "$(jq -r '.name // empty' "$manifest")" = "$name" ] \
  || fail "plugin.json name does not match source name $name"
new_version="$(jq -r '.version // empty' "$manifest")"
[[ "$new_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "plugin.json version is not semver: $new_version"

# The repository's ignore rules decide what git would commit. Check the export under those rules,
# with the repository's own .gitignore files copied to the same relative paths, so that a file the
# commit would silently drop is refused before anything is replaced.
ignore_root="$work/ignore-check"
mkdir -p "$ignore_root/image/vendor"
cp "$SCRIPT_ROOT/.gitignore" "$ignore_root/.gitignore"
cp -R "$export_path" "$ignore_root/image/vendor/$directory"
git init -q --template= "$ignore_root"
(cd "$ignore_root" && find "image/vendor/$directory" -type f) > "$work/ignore-paths"
ignored="$(git -C "$ignore_root" check-ignore --no-index --stdin < "$work/ignore-paths" || true)"
[ -z "$ignored" ] \
  || fail "the repository's .gitignore would ignore files in the new tree, so the commit would drop them: $(head -n 3 <<< "$ignored" | tr '\n' ' ')"

git -C "$work/source" cat-file commit "$commit" > "$work/commit-object"
[ "$(git hash-object -t commit "$work/commit-object")" = "$commit" ] \
  || fail "commit object does not hash to $commit"
[ "$(awk 'NR == 1 && $1 == "tree" { print $2 }' "$work/commit-object")" = "$new_tree" ] \
  || fail "commit object tree line does not match $new_tree"

jq --arg name "$name" --arg commit "$commit" --arg tree "$new_tree" --arg version "$new_version" \
  '(.sources[] | select(.name == $name)) |= (.commit = $commit | .git_tree = $tree | .version = $version)' \
  "$LOCK_PATH" > "$work/LOCK.json"
vendor_check_lock "$work/LOCK.json" || fail "updated LOCK.json does not pass the schema check"

# Stage the complete new state under image/ and verify it there before anything is renamed.
mkdir -p "$stage_root/vendor/provenance" "$stage_root/previous"
cp -R "$export_path" "$stage_root/vendor/$directory"
cp "$work/commit-object" "$stage_root/vendor/$commit_object"
cp "$work/LOCK.json" "$stage_root/vendor/LOCK.json"
vendor_check_lock "$stage_root/vendor/LOCK.json" || fail "staged LOCK.json does not pass the schema check"
vendor_verify_source "$stage_root/vendor" "$directory" "$commit" "$new_tree" "$commit_object" \
  || fail "staged vendor does not match the commit"

# Swap. Each rename is on one filesystem. The previous files are kept under previous/ until the
# final check passes, and LOCK.json moves last, so the old pin stays in force until the new one is
# complete.
swap_started=1
mv "$vendor_path" "$stage_root/previous/vendor"
mv "$stage_root/vendor/$directory" "$vendor_path"
mv "$commit_path" "$stage_root/previous/commit"
mv "$stage_root/vendor/$commit_object" "$commit_path"
mv "$LOCK_PATH" "$stage_root/previous/LOCK.json"
mv "$stage_root/vendor/LOCK.json" "$LOCK_PATH"
vendor_verify_source "$VENDOR_ROOT" "$directory" "$commit" "$new_tree" "$commit_object" \
  || fail "final check failed"
vendor_check_lock "$LOCK_PATH" || fail "final LOCK.json does not pass the schema check"
swap_done=1

echo "update-vendor: $name $old_commit ($old_version) -> $commit ($new_version)"
echo "update-vendor: run scripts/build-image.sh to rebuild the runner image"
