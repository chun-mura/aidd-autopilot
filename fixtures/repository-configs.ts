import type { RepositoryConfigLoader, RepositoryConfigResolution } from "../packages/core/src/index.js";

/** A loader that resolves every listed repository to one base branch, for tests that compose a ControllerSystem. */
export function fixedRepositoryConfigs(repositories: readonly string[], baseBranch = "main"): RepositoryConfigLoader {
  const resolution: RepositoryConfigResolution = {
    ok: true,
    base_branch: baseBranch,
    limits: { max_usd: 10, max_wall_clock_seconds: 60, max_attempts: 1 },
    blob_sha: null,
  };
  return { load: async () => new Map(repositories.map((repository) => [repository, resolution])) };
}
