#!/bin/bash
set -euo pipefail
AP_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOCK_PATH="$AP_ROOT/image/vendor/LOCK.json"

tree_digest() {
  (
    cd "$1"
    find . -type f -print0 \
      | LC_ALL=C sort -z \
      | xargs -0 shasum -a 256 \
      | shasum -a 256 \
      | awk '{print $1}'
  )
}

jq -e '
  .schema_version == 1 and
  (.sources | type == "array" and length > 0) and
  all(.sources[];
    (.name | type == "string" and length > 0) and
    (.directory | type == "string" and test("^[A-Za-z0-9._-]+$")) and
    (.commit | type == "string" and test("^[0-9a-f]{40}$")) and
    (.tree_sha256 | type == "string" and test("^[0-9a-f]{64}$")))
' "$LOCK_PATH" > /dev/null

while IFS=$'\t' read -r directory expected; do
  vendor_path="$AP_ROOT/image/vendor/$directory"
  [ -d "$vendor_path" ] || {
    echo "build-image: missing vendor directory: $directory" >&2
    exit 1
  }
  actual="$(tree_digest "$vendor_path")"
  [ "$actual" = "$expected" ] || {
    echo "build-image: vendor tree does not match LOCK.json: $directory" >&2
    exit 1
  }
done < <(jq -r '.sources[] | [.directory, .tree_sha256] | @tsv' "$LOCK_PATH")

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
  jq --arg digest "$image_digest" --arg tag "$digest_tag" \
    '.runner_image_digest = $digest | .runner_image = $tag' \
    "$AP_CONTROLLER_CONFIG" > "$config_tmp"
  chmod 600 "$config_tmp"
  mv "$config_tmp" "$AP_CONTROLLER_CONFIG"
fi

printf 'runner_image=%s\nrunner_image_digest=%s\n' "$digest_tag" "$image_digest"
