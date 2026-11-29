#!/bin/bash
set -euo pipefail
SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AP_ROOT="$(cd "${AP_BUILD_CONTEXT:-$SCRIPT_ROOT}" && pwd)"
VENDOR_ROOT="$AP_ROOT/image/vendor"
LOCK_PATH="$VENDOR_ROOT/LOCK.json"
# shellcheck source=scripts/lib/vendor.sh
source "$SCRIPT_ROOT/scripts/lib/vendor.sh"

vendor_check_lock "$LOCK_PATH"

while IFS=$'\t' read -r directory expected_commit expected_tree commit_object; do
  vendor_verify_source "$VENDOR_ROOT" "$directory" "$expected_commit" "$expected_tree" "$commit_object" || {
    echo "build-image: vendor check failed; see the reason above" >&2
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

proxy_digest="$(docker image inspect --format '{{.Id}}' aidd-autopilot-proxy:latest)"
if [[ ! "$proxy_digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "build-image: Docker returned an invalid proxy image digest" >&2
  exit 1
fi
proxy_digest_tag="aidd-autopilot-proxy:sha256-${proxy_digest#sha256:}"
docker tag aidd-autopilot-proxy:latest "$proxy_digest_tag"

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

for stage_entry in /opt/aidd-autopilot/runner.js /opt/aidd-autopilot/ingest.js /opt/aidd-autopilot/publish.js /opt/aidd-autopilot/workflow.js; do
  docker run --rm --entrypoint test aidd-autopilot-runner:latest -r "$stage_entry" || {
    echo "build-image: stage entry point is missing or unreadable: $stage_entry" >&2
    exit 1
  }
done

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
  jq --arg digest "$image_digest" --arg proxy_digest "$proxy_digest" \
    '.runner_image_digest = $digest | .runner_image = $digest | .proxy_image = $proxy_digest' \
    "$AP_CONTROLLER_CONFIG" > "$config_tmp"
  chmod 600 "$config_tmp"
  mv "$config_tmp" "$AP_CONTROLLER_CONFIG"
fi

printf 'runner_image=%s\nrunner_image_tag=%s\nrunner_image_digest=%s\nproxy_image=%s\nproxy_image_tag=%s\n' \
  "$image_digest" "$digest_tag" "$image_digest" "$proxy_digest" "$proxy_digest_tag"
