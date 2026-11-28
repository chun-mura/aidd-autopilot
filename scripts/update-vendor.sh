#!/bin/bash
# Raises one vendored plugin pin to a full commit SHA.
# Usage: scripts/update-vendor.sh <name> <40-hex commit>
#
# The repository is the one recorded in image/vendor/LOCK.json for <name>; it cannot be overridden
# here. The commit is exported into a scratch directory and its Git tree is recomputed with the same
# hashing that scripts/build-image.sh uses. The vendor directory, the commit object under
# image/vendor/provenance/ and LOCK.json are replaced only after all three agree. If the final check
# fails, the previous files are restored. Run scripts/build-image.sh afterwards to rebuild the image.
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
trap 'rm -rf "$work"' EXIT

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

git -C "$work/source" cat-file commit "$commit" > "$work/commit-object"
[ "$(git hash-object -t commit "$work/commit-object")" = "$commit" ] \
  || fail "commit object does not hash to $commit"
[ "$(awk 'NR == 1 && $1 == "tree" { print $2 }' "$work/commit-object")" = "$new_tree" ] \
  || fail "commit object tree line does not match $new_tree"

jq --arg name "$name" --arg commit "$commit" --arg tree "$new_tree" --arg version "$new_version" \
  '(.sources[] | select(.name == $name)) |= (.commit = $commit | .git_tree = $tree | .version = $version)' \
  "$LOCK_PATH" > "$work/LOCK.json"
vendor_check_lock "$work/LOCK.json" || fail "updated LOCK.json does not pass the schema check"

cp -Rp "$vendor_path" "$work/previous-vendor"
cp -p "$commit_path" "$work/previous-commit"
cp -p "$LOCK_PATH" "$work/previous-LOCK.json"
restore_previous() {
  rm -rf "$vendor_path"
  cp -Rp "$work/previous-vendor" "$vendor_path"
  cp -p "$work/previous-commit" "$commit_path"
  cp -p "$work/previous-LOCK.json" "$LOCK_PATH"
}
replace_vendor() {
  rm -rf "$vendor_path" \
    && cp -R "$export_path" "$vendor_path" \
    && cp "$work/commit-object" "$commit_path" \
    && cp "$work/LOCK.json" "$LOCK_PATH" \
    && vendor_verify_source "$VENDOR_ROOT" "$directory" "$commit" "$new_tree" "$commit_object" \
    && vendor_check_lock "$LOCK_PATH"
}
if ! replace_vendor; then
  restore_previous
  fail "final check failed; the previous $name vendor state was restored"
fi

echo "update-vendor: $name $old_commit ($old_version) -> $commit ($new_version)"
echo "update-vendor: run scripts/build-image.sh to rebuild the runner image"
