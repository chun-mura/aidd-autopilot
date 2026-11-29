import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Controller data directories must not sit under a group/other-writable ancestor, and Linux /tmp is
// sticky and world-writable. Point the tests' temporary directories at a private root in the repository
// (node_modules is git-ignored) so the tests behave the same on macOS and Linux.
const temporaryRoot = fileURLToPath(new URL("../../node_modules/.cache/aidd-controller-tests/", import.meta.url));
mkdirSync(temporaryRoot, { recursive: true, mode: 0o700 });

export default defineConfig({
  resolve: {
    alias: {
      "@aidd-autopilot/adapter-github": fileURLToPath(new URL("../../packages/adapter-github/src/github-issue-source.ts", import.meta.url)),
      "@aidd-autopilot/contracts": fileURLToPath(new URL("../../packages/contracts/src/index.ts", import.meta.url)),
      "@aidd-autopilot/core": fileURLToPath(new URL("../../packages/core/src/index.ts", import.meta.url)),
      "@aidd-autopilot/platform-docker/egress-proxy": fileURLToPath(new URL("../../packages/platform-docker/src/egress-proxy.ts", import.meta.url)),
      "@aidd-autopilot/platform-docker": fileURLToPath(new URL("../../packages/platform-docker/src/index.ts", import.meta.url)),
    },
  },
  test: {
    env: { TMPDIR: temporaryRoot },
  },
});
