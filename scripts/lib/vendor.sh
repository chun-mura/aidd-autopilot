# shellcheck shell=bash
# Shared by scripts/check-vendor.sh (run by build-image.sh and CI) and scripts/update-vendor.sh. All of
# them must hash a vendor directory the same way: a pin written by the updater has to pass the check
# that the image build runs.
# This file is sourced, not executed.

# Prints the Git tree hash of a vendor directory and fails if any step fails. Callers use it inside
# `||` and `$( )`, where `set -e` does not apply, so every step is chained explicitly.
vendor_git_tree() {
  local vendor_path="$1"
  local temporary_repository tree status=0
  temporary_repository="$(mktemp -d "${TMPDIR:-/tmp}/aidd-vendor-git.XXXXXX")" || return 1
  # An empty template keeps the local git template (hooks, info/) out of the hash repository.
  if git init --bare -q --template= "$temporary_repository/repository.git" \
    && mkdir -p "$temporary_repository/repository.git/info" \
    && printf '%s\n' '* -text -filter -ident -working-tree-encoding' \
      > "$temporary_repository/repository.git/info/attributes" \
    && GIT_INDEX_FILE="$temporary_repository/index" git \
      -c core.autocrlf=false \
      -c core.attributesfile=/dev/null \
      -c core.filemode=true \
      -c core.symlinks=true \
      --git-dir="$temporary_repository/repository.git" \
      --work-tree="$vendor_path" \
      add --all --force . \
    && tree="$(GIT_INDEX_FILE="$temporary_repository/index" git \
      --git-dir="$temporary_repository/repository.git" \
      write-tree)"; then
    printf '%s\n' "$tree"
  else
    status=1
  fi
  rm -rf "$temporary_repository"
  return "$status"
}

# Fails unless the LOCK.json file has the schema that the verification below relies on.
vendor_check_lock() {
  jq -e '
    .schema_version == 2 and
    (.sources | type == "array" and length > 0) and
    all(.sources[];
      (.name | type == "string" and length > 0) and
      (.repository | type == "string" and test("^https://[^ ]+$")) and
      (.directory | type == "string" and test("^[A-Za-z0-9._-]+$")) and
      (.commit | type == "string" and test("^[0-9a-f]{40}$")) and
      (.git_tree | type == "string" and test("^[0-9a-f]{40}$")) and
      (.version | type == "string" and length > 0) and
      (.commit_object | type == "string" and test("^provenance/[A-Za-z0-9._-]+[.]commit$")))
  ' "$1" > /dev/null
}

# Fails with a reason on stderr unless the vendor directory, its commit object and its Git tree
# all match the LOCK.json entry. Arguments: vendor root, directory, commit, tree, commit object.
vendor_verify_source() {
  local vendor_root="$1"
  local directory="$2"
  local expected_commit="$3"
  local expected_tree="$4"
  local commit_object="$5"
  local vendor_path="$vendor_root/$directory"
  local commit_path="$vendor_root/$commit_object"
  local actual_commit recorded_tree actual_tree

  [ -d "$vendor_path" ] || {
    echo "vendor check: missing vendor directory: $directory" >&2
    return 1
  }
  [ -f "$commit_path" ] || {
    echo "vendor check: missing vendor commit object: $directory" >&2
    return 1
  }
  actual_commit="$(git hash-object -t commit "$commit_path")"
  recorded_tree="$(awk 'NR == 1 && $1 == "tree" { print $2 }' "$commit_path")"
  # The || branch must run when either comparison fails, which is the intent of this A && B || C form.
  # shellcheck disable=SC2015
  [ "$actual_commit" = "$expected_commit" ] && [ "$recorded_tree" = "$expected_tree" ] || {
    echo "vendor check: vendor commit provenance does not match LOCK.json: $directory" >&2
    return 1
  }
  actual_tree="$(vendor_git_tree "$vendor_path")" || {
    echo "vendor check: could not hash the vendor directory: $directory" >&2
    return 1
  }
  [ "$actual_tree" = "$expected_tree" ] || {
    echo "vendor check: vendor Git tree does not match LOCK.json: $directory" >&2
    return 1
  }
}
