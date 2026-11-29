import { spawn } from "node:child_process";

const INSPECT_TIMEOUT_MS = 30_000;
const INSPECT_MAX_OUTPUT_BYTES = 1024 * 1024;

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
export async function checkImagePins(runtime: string, images: readonly PinnedImageRequest[], argv0?: string | undefined): Promise<PinnedImageCheck[]> {
  const checks: PinnedImageCheck[] = [];
  for (const image of images) checks.push(await checkImagePin(runtime, argv0, image));
  return checks;
}

/** Throws before any container starts when a pinned image is missing or does not match its digest. */
export async function assertImagePins(runtime: string, images: readonly PinnedImageRequest[], argv0?: string | undefined): Promise<void> {
  const failed = (await checkImagePins(runtime, images, argv0)).filter((check) => !check.ok);
  if (failed.length === 0) return;
  const details = failed.map((check) => `${check.role} image ${check.ref}: ${check.problem}`).join("; ");
  throw new Error(`Production dispatch refused: ${details}. Run "controller verify-images" and roll back to a pinned digest that passes.`);
}

async function checkImagePin(runtime: string, argv0: string | undefined, image: PinnedImageRequest): Promise<PinnedImageCheck> {
  let inspected: InspectedImage;
  try {
    inspected = JSON.parse(await inspectImage(runtime, argv0, image.ref)) as InspectedImage;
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

/**
 * Uses spawn rather than execFile because execFile ignores argv0. Keeps the 30 second timeout and the
 * 1 MiB output cap that execFile enforced here.
 */
function inspectImage(runtime: string, argv0: string | undefined, ref: string): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    const child = spawn(runtime, ["image", "inspect", "--format", "{{json .}}", ref], {
      ...(argv0 === undefined ? {} : { argv0 }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let length = 0;
    let failure: Error | undefined;
    const fail = (reason: string) => {
      if (failure !== undefined) return;
      failure = new Error(reason);
      child.kill();
    };
    const timer = setTimeout(() => fail("docker image inspect timed out"), INSPECT_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > INSPECT_MAX_OUTPUT_BYTES) fail("docker image inspect output exceeded the buffer limit");
      else chunks.push(chunk);
    });
    child.stderr.resume();
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (failure !== undefined) reject(failure);
      else if (code === 0) resolveOutput(Buffer.concat(chunks).toString("utf8"));
      else reject(new Error(`docker image inspect exited with ${code}`));
    });
  });
}
