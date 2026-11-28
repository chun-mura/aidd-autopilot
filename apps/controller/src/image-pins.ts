import { execFile } from "node:child_process";

// Checks that the configured runner and proxy images are present locally and are the exact images
// their digests name. Dispatch calls assertImagePins before any container starts, so a missing or
// substituted image fails closed. Rollback is a config change to an earlier pinned digest that passes here.

export type PinnedImageRole = "runner" | "proxy";

export interface PinnedImageRequest {
  role: PinnedImageRole;
  ref: string;
}

export interface PinnedImageCheck extends PinnedImageRequest {
  ok: boolean;
  /** Local image ID (content digest) when the image is present. */
  image_id?: string;
  problem?: string;
}

interface InspectedImage {
  Id?: unknown;
  RepoDigests?: unknown;
}

/** The digest part of an image reference: the whole value for `sha256:<hex>`, the part after `@` otherwise. */
export function digestOf(ref: string): string {
  return ref.slice(ref.lastIndexOf("@") + 1);
}

/**
 * For each image, `docker image inspect` must succeed. A bare `sha256:` reference must equal the local
 * image ID. A `name@sha256:` reference must appear in the image's repository digests. Never throws for a
 * bad image; the caller decides what to do with the checks.
 */
export async function checkImagePins(runtime: string, images: readonly PinnedImageRequest[]): Promise<PinnedImageCheck[]> {
  const checks: PinnedImageCheck[] = [];
  for (const image of images) checks.push(await checkImagePin(runtime, image));
  return checks;
}

/** Throws before any container starts when a pinned image is missing or does not match its digest. */
export async function assertImagePins(runtime: string, images: readonly PinnedImageRequest[]): Promise<void> {
  const failed = (await checkImagePins(runtime, images)).filter((check) => !check.ok);
  if (failed.length === 0) return;
  const details = failed.map((check) => `${check.role} image ${check.ref}: ${check.problem}`).join("; ");
  throw new Error(`Production dispatch refused: ${details}. Run "controller verify-images" and roll back to a pinned digest that passes.`);
}

async function checkImagePin(runtime: string, image: PinnedImageRequest): Promise<PinnedImageCheck> {
  let inspected: InspectedImage;
  try {
    inspected = JSON.parse(await inspectImage(runtime, image.ref)) as InspectedImage;
  } catch {
    return { ...image, ok: false, problem: "not present locally (docker image inspect failed)" };
  }
  const imageId = typeof inspected.Id === "string" ? inspected.Id : undefined;
  if (imageId === undefined) return { ...image, ok: false, problem: "inspect returned no image ID" };
  if (image.ref.startsWith("sha256:")) {
    if (imageId !== image.ref) return { ...image, ok: false, image_id: imageId, problem: `local image ID ${imageId} does not match the pinned digest` };
  } else {
    const repositoryDigests = Array.isArray(inspected.RepoDigests) ? inspected.RepoDigests : [];
    if (!repositoryDigests.some((entry) => typeof entry === "string" && sameRepositoryDigest(entry, image.ref))) {
      return { ...image, ok: false, image_id: imageId, problem: "no local repository digest matches the pinned reference" };
    }
  }
  return { ...image, ok: true, image_id: imageId };
}

/**
 * Two `name@sha256:` references name the same image when their digests are equal and their
 * repositories normalize to the same name. Normalization drops any tag and the `index.docker.io`
 * alias, and a Docker Hub name without a namespace gets `library/`, the way Docker reports it in
 * RepoDigests. Any other registry or repository spelling must match exactly.
 */
export function sameRepositoryDigest(first: string, second: string): boolean {
  const left = parseRepositoryDigest(first);
  const right = parseRepositoryDigest(second);
  return left !== undefined && right !== undefined && left.digest === right.digest && left.repository === right.repository;
}

function parseRepositoryDigest(ref: string): { repository: string; digest: string } | undefined {
  const match = /^(.+)@(sha256:[0-9a-f]{64})$/.exec(ref);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  const name = match[1].replace(/:[^/:]+$/, "");
  const segments = name.split("/");
  const hasRegistry = segments.length > 1 && /[.:]|^localhost$/.test(segments[0]!);
  let domain = hasRegistry ? segments.shift()! : "docker.io";
  if (domain === "index.docker.io") domain = "docker.io";
  let path = segments.join("/");
  if (domain === "docker.io" && !path.includes("/")) path = `library/${path}`;
  return { repository: `${domain}/${path}`, digest: match[2] };
}

function inspectImage(runtime: string, ref: string): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    execFile(runtime, ["image", "inspect", "--format", "{{json .}}", ref], { timeout: 30_000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error === null) resolveOutput(stdout);
      else reject(error);
    });
  });
}
