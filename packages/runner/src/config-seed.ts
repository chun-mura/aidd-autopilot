import { chmod, cp, lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * Copies the image's Claude plugin configuration into the writable config directory.
 *
 * The target already exists: it is a tmpfs mounted by the host, owned by root, with the workflow
 * group and the setgid bit, so every entry created under it inherits the workflow group. The
 * runner has no CAP_CHOWN, so ownership cannot be moved to the workflow uid. Instead each copied
 * entry gets group read and write, which lets the workflow update its own state. The image root
 * filesystem is read-only, so the seed is the only plugin source the workflow ever sees.
 */
export async function seedClaudeConfig(seedDirectory: string, targetDirectory: string): Promise<void> {
  for (const entry of await readdir(seedDirectory)) {
    await cp(join(seedDirectory, entry), join(targetDirectory, entry), {
      recursive: true,
      errorOnExist: true,
      force: false,
      verbatimSymlinks: true,
    });
    await grantGroupAccess(join(targetDirectory, entry));
  }
}

async function grantGroupAccess(path: string): Promise<void> {
  const metadata = await lstat(path);
  if (metadata.isSymbolicLink()) return;
  if (metadata.isDirectory()) {
    await chmod(path, (metadata.mode & 0o7777) | 0o070);
    for (const entry of await readdir(path)) {
      await grantGroupAccess(join(path, entry));
    }
    return;
  }
  if (metadata.isFile()) await chmod(path, (metadata.mode & 0o7777) | 0o060);
}
