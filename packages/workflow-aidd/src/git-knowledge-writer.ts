import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BaseFile, KnowledgeWriter } from "./knowledge.js";

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Large enough for any knowledge file the limits allow to grow; a bigger base file is not edited. */
const MAX_BASE_FILE_BYTES = 1024 * 1024;
const IDENTITY = { GIT_AUTHOR_NAME: "aidd-autopilot", GIT_AUTHOR_EMAIL: "aidd-autopilot@users.noreply.github.com" };

/**
 * Writes the knowledge branch with git plumbing only: the base commit's tree is read into a temporary index, the new
 * blobs replace their entries, and the commit's single parent is the base commit. The work tree, the index of the
 * workspace, and HEAD are never touched, so the work branch cannot change, and a symbolic link in the base tree is
 * never followed (it is reported as unsupported instead).
 */
export class GitKnowledgeWriter implements KnowledgeWriter {
  async readBaseFile(input: { cwd: string; base: string; path: string }): Promise<BaseFile> {
    if (!OBJECT_ID.test(input.base)) return { kind: "unsupported" };
    const entry = (await git(input.cwd, ["--literal-pathspecs", "ls-tree", "-z", input.base, "--", input.path])).split("\0")
      .filter((line) => line.length > 0);
    if (entry.length === 0) return { kind: "absent" };
    const match = /^(\d{6}) blob ([0-9a-f]+)\t(.*)$/s.exec(entry[0]!);
    if (entry.length !== 1 || match === null || match[3] !== input.path || (match[1] !== "100644" && match[1] !== "100755")) {
      return { kind: "unsupported" };
    }
    const size = Number((await git(input.cwd, ["cat-file", "-s", match[2]!])).trim());
    if (!Number.isSafeInteger(size) || size > MAX_BASE_FILE_BYTES) return { kind: "unsupported" };
    const bytes = await gitBuffer(input.cwd, ["cat-file", "blob", match[2]!]);
    const text = bytes.toString("utf8");
    if (text.includes("\0") || !Buffer.from(text, "utf8").equals(bytes)) return { kind: "unsupported" };
    return { kind: "file", text };
  }

  async writeBranch(input: { cwd: string; base: string; branch: string; files: Array<{ path: string; content: string }>; message: string }): Promise<void> {
    if (!OBJECT_ID.test(input.base)) throw new Error("Knowledge base must be a full commit id");
    const scratch = await mkdtemp(join(tmpdir(), "aidd-knowledge-"));
    try {
      const environment = { GIT_INDEX_FILE: join(scratch, "index") };
      await git(input.cwd, ["read-tree", input.base], environment);
      for (const file of input.files) {
        const blob = (await git(input.cwd, ["hash-object", "-w", "--stdin"], {}, file.content)).trim();
        await git(input.cwd, ["update-index", "--add", "--cacheinfo", `100644,${blob},${file.path}`], environment);
      }
      const tree = (await git(input.cwd, ["write-tree"], environment)).trim();
      const commit = (await git(input.cwd, ["commit-tree", tree, "-p", input.base, "-m", input.message], {
        ...IDENTITY,
        GIT_COMMITTER_NAME: IDENTITY.GIT_AUTHOR_NAME,
        GIT_COMMITTER_EMAIL: IDENTITY.GIT_AUTHOR_EMAIL,
      })).trim();
      // The empty old value makes the update fail when the branch already exists.
      await git(input.cwd, ["update-ref", `refs/heads/${input.branch}`, commit, ""]);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}

function git(cwd: string, arguments_: string[], environment: Record<string, string> = {}, input?: string): Promise<string> {
  return gitBuffer(cwd, arguments_, environment, input).then((bytes) => bytes.toString("utf8"));
}

function gitBuffer(cwd: string, arguments_: string[], environment: Record<string, string> = {}, input?: string): Promise<Buffer> {
  return new Promise((resolveOutput, reject) => {
    // Replacement refs would let the workspace show other objects than the ones the bundle carries.
    const child = execFile("git", ["--no-replace-objects", ...arguments_], {
      cwd,
      encoding: "buffer",
      maxBuffer: 4 * MAX_BASE_FILE_BYTES,
      env: { ...process.env, ...environment },
    }, (error, stdout, stderr) => {
      if (error !== null) reject(new Error(stderr.toString("utf8").trim() || error.message));
      else resolveOutput(stdout);
    });
    child.stdin?.end(input);
  });
}
