export function parseRepository(repository: string): { owner: string; repo: string } {
  const components = repository.split("/");
  const owner = components[0];
  const repo = components[1];
  if (components.length !== 2 || owner === undefined || owner.length === 0 || repo === undefined || repo.length === 0) {
    throw new Error(`Invalid GitHub repository: ${repository}`);
  }
  return { owner, repo };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
