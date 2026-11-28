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
    if (!repositoryDigests.includes(image.ref)) {
      return { ...image, ok: false, image_id: imageId, problem: "no local repository digest matches the pinned reference" };
    }
  }
  return { ...image, ok: true, image_id: imageId };
}

function inspectImage(runtime: string, ref: string): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    execFile(runtime, ["image", "inspect", "--format", "{{json .}}", ref], { timeout: 30_000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error === null) resolveOutput(stdout);
      else reject(error);
    });
  });
}
