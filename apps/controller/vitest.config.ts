import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@aidd-autopilot/adapter-github": fileURLToPath(new URL("../../packages/adapter-github/src/github-issue-source.ts", import.meta.url)),
      "@aidd-autopilot/contracts": fileURLToPath(new URL("../../packages/contracts/src/index.ts", import.meta.url)),
      "@aidd-autopilot/core": fileURLToPath(new URL("../../packages/core/src/index.ts", import.meta.url)),
      "@aidd-autopilot/platform-docker/egress-proxy": fileURLToPath(new URL("../../packages/platform-docker/src/egress-proxy.ts", import.meta.url)),
      "@aidd-autopilot/platform-docker": fileURLToPath(new URL("../../packages/platform-docker/src/docker-launcher.ts", import.meta.url)),
    },
  },
});
