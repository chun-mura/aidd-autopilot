#!/bin/bash
set -euo pipefail
SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AP_ROOT="$(cd "${AP_BUILD_CONTEXT:-$SCRIPT_ROOT}" && pwd)"
VENDOR_ROOT="$AP_ROOT/image/vendor"
LOCK_PATH="$VENDOR_ROOT/LOCK.json"

git_tree() {
  local vendor_path="$1"
  local temporary_repository
  temporary_repository="$(mktemp -d "${TMPDIR:-/tmp}/aidd-vendor-git.XXXXXX")"
  git init --bare -q "$temporary_repository/repository.git"
  mkdir "$temporary_repository/repository.git/info"
  printf '%s\n' '* -text -filter -ident -working-tree-encoding' \
    > "$temporary_repository/repository.git/info/attributes"
  GIT_INDEX_FILE="$temporary_repository/index" git \
    -c core.autocrlf=false \
    -c core.attributesfile=/dev/null \
    -c core.filemode=true \
    -c core.symlinks=true \
    --git-dir="$temporary_repository/repository.git" \
    --work-tree="$vendor_path" \
    add --all --force .
  GIT_INDEX_FILE="$temporary_repository/index" git \
    --git-dir="$temporary_repository/repository.git" \
    write-tree
  rm -rf "$temporary_repository"
}

jq -e '
  .schema_version == 2 and
  (.sources | type == "array" and length > 0) and
  all(.sources[];
    (.name | type == "string" and length > 0) and
    (.directory | type == "string" and test("^[A-Za-z0-9._-]+$")) and
    (.commit | type == "string" and test("^[0-9a-f]{40}$")) and
    (.git_tree | type == "string" and test("^[0-9a-f]{40}$")) and
    (.commit_object | type == "string" and test("^provenance/[A-Za-z0-9._-]+[.]commit$")))
' "$LOCK_PATH" > /dev/null

while IFS=$'\t' read -r directory expected_commit expected_tree commit_object; do
  vendor_path="$VENDOR_ROOT/$directory"
  commit_path="$VENDOR_ROOT/$commit_object"
  [ -d "$vendor_path" ] || {
    echo "build-image: missing vendor directory: $directory" >&2
    exit 1
  }
  [ -f "$commit_path" ] || {
    echo "build-image: missing vendor commit object: $directory" >&2
    exit 1
  }
  actual_commit="$(git hash-object -t commit "$commit_path")"
  recorded_tree="$(awk 'NR == 1 && $1 == "tree" { print $2 }' "$commit_path")"
  [ "$actual_commit" = "$expected_commit" ] && [ "$recorded_tree" = "$expected_tree" ] || {
    echo "build-image: vendor commit provenance does not match LOCK.json: $directory" >&2
    exit 1
  }
  actual_tree="$(git_tree "$vendor_path")"
  [ "$actual_tree" = "$expected_tree" ] || {
    echo "build-image: vendor Git tree does not match LOCK.json: $directory" >&2
    exit 1
  }
done < <(jq -r '.sources[] | [.directory, .commit, .git_tree, .commit_object] | @tsv' "$LOCK_PATH")

lock_digest="$(shasum -a 256 "$LOCK_PATH" | awk '{print $1}')"
lock_tag="aidd-autopilot-runner:lock-$lock_digest"

npm run build --prefix "$AP_ROOT/packages/runner"
npm run build --prefix "$AP_ROOT/packages/workflow-aidd"
docker build \
  --label "dev.aidd-autopilot.vendor-lock-sha256=$lock_digest" \
  -f "$AP_ROOT/image/Dockerfile" \
  -t aidd-autopilot-runner:latest \
  -t "$lock_tag" \
  "$AP_ROOT"
docker build -f "$AP_ROOT/image/proxy/Dockerfile" -t aidd-autopilot-proxy:latest "$AP_ROOT"

image_digest="$(docker image inspect --format '{{.Id}}' aidd-autopilot-runner:latest)"
if [[ ! "$image_digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "build-image: Docker returned an invalid image digest" >&2
  exit 1
fi
digest_tag="aidd-autopilot-runner:sha256-${image_digest#sha256:}"
docker tag aidd-autopilot-runner:latest "$digest_tag"

for workflow_prompt in triage design-generate design-review design-fix implement verify review; do
  prompt_path="/opt/assets/prompts/$workflow_prompt.md"
  docker run --rm --entrypoint test aidd-autopilot-runner:latest -r "$prompt_path" || {
    echo "build-image: workflow prompt asset failed the runtime load check: $workflow_prompt" >&2
    exit 1
  }
  docker run --rm --entrypoint test aidd-autopilot-runner:latest ! -w "$prompt_path" || {
    echo "build-image: workflow prompt asset is writable by the runner: $workflow_prompt" >&2
    exit 1
  }
done
docker run --rm --entrypoint test aidd-autopilot-runner:latest ! -w /opt/assets/prompts || {
  echo "build-image: workflow prompt directory is writable by the runner" >&2
  exit 1
}

docker build \
  -f "$AP_ROOT/image/Dockerfile.legacy" \
  -t aidd-autopilot-legacy:latest \
  --build-arg "MODULAR_IMAGE=$digest_tag" \
  "$AP_ROOT"
legacy_image_digest="$(docker image inspect --format '{{.Id}}' aidd-autopilot-legacy:latest)"
if [[ ! "$legacy_image_digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "build-image: Docker returned an invalid legacy image digest" >&2
  exit 1
fi
legacy_digest_tag="aidd-autopilot-legacy:sha256-${legacy_image_digest#sha256:}"
docker tag aidd-autopilot-legacy:latest "$legacy_digest_tag"

plugin_status="$(docker run --rm --entrypoint claude aidd-autopilot-runner:latest plugin list 2>&1)"
if [[ "$plugin_status" != *"aidd@aidd"* ]] \
  || [[ "$plugin_status" != *"superpowers@superpowers-marketplace"* ]] \
  || [[ "$plugin_status" == *"failed to load"* ]]; then
  echo "build-image: vendored plugins failed the runtime load check" >&2
  exit 1
fi

if [ -n "${AP_CONTROLLER_CONFIG:-}" ]; then
  [ -f "$AP_CONTROLLER_CONFIG" ] || {
    echo "build-image: controller config not found" >&2
    exit 1
  }
  config_dir="$(cd "$(dirname "$AP_CONTROLLER_CONFIG")" && pwd)"
  config_tmp="$(mktemp "$config_dir/.controller-config.XXXXXX")"
  jq --arg digest "$image_digest" \
    '.runner_image_digest = $digest | .runner_image = $digest' \
    "$AP_CONTROLLER_CONFIG" > "$config_tmp"
  chmod 600 "$config_tmp"
  mv "$config_tmp" "$AP_CONTROLLER_CONFIG"
fi

if [ -n "${AP_LEGACY_CONFIG:-}" ]; then
  [ -f "$AP_LEGACY_CONFIG" ] || {
    echo "build-image: legacy config not found" >&2
    exit 1
  }
  legacy_config_dir="$(cd "$(dirname "$AP_LEGACY_CONFIG")" && pwd)"
  legacy_config_tmp="$(mktemp "$legacy_config_dir/.legacy-config.XXXXXX")"
  jq --arg digest "$legacy_image_digest" '.image = $digest' \
    "$AP_LEGACY_CONFIG" > "$legacy_config_tmp"
  chmod 600 "$legacy_config_tmp"
  mv "$legacy_config_tmp" "$AP_LEGACY_CONFIG"
fi

printf 'runner_image=%s\nrunner_image_tag=%s\nrunner_image_digest=%s\nlegacy_image=%s\nlegacy_image_tag=%s\n' \
  "$image_digest" "$digest_tag" "$image_digest" "$legacy_image_digest" "$legacy_digest_tag"
