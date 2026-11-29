#!/bin/bash
# Checks every vendored source against image/vendor/LOCK.json. Shared by scripts/build-image.sh and
# the CI workflow (.github/workflows/ci.yml), so a checkout that passes here is one the image build accepts.
# Usage: scripts/check-vendor.sh   (AP_BUILD_CONTEXT selects another repository root, as for build-image.sh)
set -euo pipefail
SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AP_ROOT="$(cd "${AP_BUILD_CONTEXT:-$SCRIPT_ROOT}" && pwd)"
VENDOR_ROOT="$AP_ROOT/image/vendor"
LOCK_PATH="$VENDOR_ROOT/LOCK.json"
# shellcheck source=scripts/lib/vendor.sh
source "$SCRIPT_ROOT/scripts/lib/vendor.sh"

vendor_check_lock "$LOCK_PATH" || {
  echo "check-vendor: LOCK.json does not pass the schema check" >&2
  exit 1
}

while IFS=$'\t' read -r directory expected_commit expected_tree commit_object; do
  vendor_verify_source "$VENDOR_ROOT" "$directory" "$expected_commit" "$expected_tree" "$commit_object" || {
    echo "check-vendor: vendor check failed; see the reason above" >&2
    exit 1
  }
done < <(jq -r '.sources[] | [.directory, .commit, .git_tree, .commit_object] | @tsv' "$LOCK_PATH")
