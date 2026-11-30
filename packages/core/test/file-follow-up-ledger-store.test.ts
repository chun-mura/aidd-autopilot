import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { autopilotLedger } from "../../../fixtures/follow-up.js";
import { FileFollowUpLedgerStore, ledgerFileName } from "../src/index.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function store(): Promise<{ store: FileFollowUpLedgerStore; directory: string }> {
  const root = await mkdtemp(join(tmpdir(), "aidd-ledger-"));
  directories.push(root);
  const directory = join(root, "pull-requests");
  return { store: new FileFollowUpLedgerStore(directory), directory };
}

describe("FileFollowUpLedgerStore", () => {
  it("writes one owner-only file per pull request and reads it back", async () => {
    const { store: ledgers, directory } = await store();
    await ledgers.save(autopilotLedger());

    expect(await ledgers.load("owner/repo", 12)).toEqual(autopilotLedger());
    expect(await ledgers.list()).toEqual([autopilotLedger()]);
    expect((await stat(join(directory, "owner__repo__12.json"))).mode & 0o777).toBe(0o600);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect(await readdir(directory)).toEqual(["owner__repo__12.json"]);
  });

  it("returns nothing for a missing directory or ledger", async () => {
    const { store: ledgers } = await store();
    expect(await ledgers.list()).toEqual([]);
    expect(await ledgers.load("owner/repo", 1)).toBeUndefined();
  });

  it("skips a file that is not a ledger or whose name does not match its pull request", async () => {
    const { store: ledgers, directory } = await store();
    await ledgers.save(autopilotLedger());
    await writeFile(join(directory, "broken.json"), "{");
    await writeFile(join(directory, "owner__repo__13.json"), JSON.stringify(autopilotLedger()));

    expect((await ledgers.list()).map((ledger) => ledger.number)).toEqual([12]);
  });

  it("refuses a repository or number that could leave the directory", () => {
    expect(() => ledgerFileName("../x/repo", 1)).toThrow();
    expect(() => ledgerFileName("owner/repo/extra", 1)).toThrow();
    expect(() => ledgerFileName("owner/repo", 0)).toThrow();
  });
});
