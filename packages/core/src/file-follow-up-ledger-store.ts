import { chmod, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { FollowUpLedger, FollowUpLedgerStore } from "./follow-up.js";

/**
 * Ledgers under `<data_directory>/<mode>/pull-requests/`, one owner-only file per pull request, named
 * `<owner>__<repo>__<number>.json`. A save writes a temporary file and renames it, so a reader sees the old or
 * the new ledger, never part of one.
 */
export class FileFollowUpLedgerStore implements FollowUpLedgerStore {
  constructor(private readonly directory: string) {}

  async list(): Promise<FollowUpLedger[]> {
    let names: string[];
    try {
      names = await readdir(this.directory);
    } catch (error: unknown) {
      if (isMissingFile(error)) return [];
      throw error;
    }
    const ledgers: FollowUpLedger[] = [];
    for (const name of names.filter((candidate) => candidate.endsWith(".json")).sort()) {
      const ledger = parseLedger(await readFile(join(this.directory, name), "utf8"));
      if (ledger !== undefined && ledgerFileName(ledger.repository, ledger.number) === name) ledgers.push(ledger);
    }
    return ledgers;
  }

  async load(repository: string, number: number): Promise<FollowUpLedger | undefined> {
    try {
      return parseLedger(await readFile(join(this.directory, ledgerFileName(repository, number)), "utf8"));
    } catch (error: unknown) {
      if (isMissingFile(error)) return undefined;
      throw error;
    }
  }

  async save(ledger: FollowUpLedger): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    const path = join(this.directory, ledgerFileName(ledger.repository, ledger.number));
    const temporary = `${path}.tmp`;
    try {
      const file = await open(temporary, "w", 0o600);
      try {
        await file.chmod(0o600);
        await file.writeFile(`${JSON.stringify(ledger)}\n`, "utf8");
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, path);
    } catch (error: unknown) {
      await rm(temporary, { force: true });
      throw error;
    }
  }
}

export function ledgerFileName(repository: string, number: number): string {
  const [owner, repo, ...rest] = repository.split("/");
  if (owner === undefined || repo === undefined || rest.length > 0 || !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)
    || owner.startsWith(".") || repo.startsWith(".")) {
    throw new Error(`Invalid repository for a follow-up ledger: ${repository}`);
  }
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`Invalid pull request number for a follow-up ledger: ${number}`);
  return `${owner}__${repo}__${number}.json`;
}

/** A file that does not read as a ledger is skipped, never followed up. */
function parseLedger(text: string): FollowUpLedger | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const ledger = value as Partial<FollowUpLedger>;
  if (ledger.schema_version !== 1 || typeof ledger.repository !== "string" || !Number.isSafeInteger(ledger.number)
    || typeof ledger.branch !== "string" || !Array.isArray(ledger.runs) || !Array.isArray(ledger.notified)
    || typeof ledger.consecutive_failures?.run !== "number") return undefined;
  return ledger as FollowUpLedger;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
