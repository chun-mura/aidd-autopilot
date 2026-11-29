import { fileURLToPath } from "node:url";
import { defineWorkspace } from "vitest/config";

export default defineWorkspace([
  "packages/*",
  "apps/*",
  {
    resolve: {
      alias: {
        "@aidd-autopilot/contracts": fileURLToPath(new URL("./packages/contracts/src/index.ts", import.meta.url)),
        "@aidd-autopilot/core": fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url)),
        "@aidd-autopilot/adapter-github": fileURLToPath(new URL("./packages/adapter-github/src/github-issue-source.ts", import.meta.url)),
        "@aidd-autopilot/platform-docker/egress-proxy": fileURLToPath(new URL("./packages/platform-docker/src/egress-proxy.ts", import.meta.url)),
        "@aidd-autopilot/platform-docker": fileURLToPath(new URL("./packages/platform-docker/src/index.ts", import.meta.url)),
        "@aidd-autopilot/workflow-aidd": fileURLToPath(new URL("./packages/workflow-aidd/src/index.ts", import.meta.url)),
      },
    },
    test: {
      name: "e2e",
      include: ["tests/e2e/**/*.test.ts"],
    },
  },
  {
    // Real-Docker boundary tests. Excluded from `npm test` and run by
    // `npm run test:docker`, which sets AIDD_DOCKER_TESTS=1.
    test: {
      name: "docker",
      include: ["tests/docker/**/*.test.ts"],
      // Files share one Docker daemon. The drill files count every labeled resource, so they must not overlap.
      fileParallelism: false,
      testTimeout: 120_000,
      hookTimeout: 600_000,
    },
  },
]);
