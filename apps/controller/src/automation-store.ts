import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AutomationState, AutomationStateStore, FireRecord, FireStore } from "@aidd-autopilot/core";
import { acquireAdvisoryGate } from "./process-lock.js";

// Automation state and fire records live in the mode directory next to the run records, owner-only, and are
// written atomically (temporary file, fsync, rename). A state update holds a per-automation flock so a tick
// and a fire worker never lose each other's change.

const AUTOMATION_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const REPOSITORY_PART = /^[A-Za-z0-9_.-]+$/;
const FIRE_ID = /^fire-[A-Za-z0-9-]{1,64}$/;
const LOCK_WAIT_MS = 10_000;
const LOCK_POLL_MS = 25;

export function automationsDirectory(modeDirectory: string): string {
  return join(modeDirectory, "automations");
}

export function automationFiresDirectory(modeDirectory: string): string {
  return join(modeDirectory, "automation-fires");
}

export class FileAutomationStateStore implements AutomationStateStore {
  constructor(private readonly directory: string) {}

  async load(repository: string, automationId: string): Promise<AutomationState | undefined> {
    return readJson<AutomationState>(this.path(repository, automationId));
  }

  async update(repository: string, automationId: string, change: (current: AutomationState | undefined) => AutomationState | undefined): Promise<void> {
    const path = this.path(repository, automationId);
    await ensureOwnerOnlyDirectory(this.directory);
    const lock = await waitForGate(`${path}.lock`);
    try {
      const next = change(await readJson<AutomationState>(path));
      if (next === undefined) await rm(path, { force: true });
      else await writeJsonAtomically(path, next);
    } finally {
      await lock.close();
    }
  }

  async list(): Promise<AutomationState[]> {
    const states: AutomationState[] = [];
    for (const name of await listJson(this.directory)) {
      const state = await readJson<AutomationState>(join(this.directory, name)).catch(() => undefined);
      if (state !== undefined && typeof state.repository === "string" && typeof state.automation_id === "string") states.push(state);
    }
    return states;
  }

  async remove(repository: string, automationId: string): Promise<void> {
    await this.update(repository, automationId, () => undefined);
    await rm(`${this.path(repository, automationId)}.lock`, { force: true });
  }

  /** `<owner>__<repo>__<id>.json`. Every part is checked, so no repository text can form a path. */
  private path(repository: string, automationId: string): string {
    const [owner, repo, ...rest] = repository.split("/");
    if (rest.length > 0 || owner === undefined || repo === undefined || !REPOSITORY_PART.test(owner) || !REPOSITORY_PART.test(repo)) {
      throw new Error(`Invalid repository for automation state: ${JSON.stringify(repository)}`);
    }
    if (!AUTOMATION_ID.test(automationId)) throw new Error(`Invalid automation id: ${JSON.stringify(automationId)}`);
    return join(this.directory, `${owner}__${repo}__${automationId}.json`);
  }
}

export class FileFireStore implements FireStore {
  constructor(private readonly directory: string) {}

  async load(fireId: string): Promise<FireRecord | undefined> {
    return readJson<FireRecord>(this.path(fireId));
  }

  async save(record: FireRecord): Promise<void> {
    await ensureOwnerOnlyDirectory(this.directory);
    await writeJsonAtomically(this.path(record.fire_id), record);
  }

  /** Every readable fire record. An unreadable one is skipped: it holds no slot and fires nothing. */
  async list(): Promise<FireRecord[]> {
    const records: FireRecord[] = [];
    for (const name of await listJson(this.directory)) {
      const record = await readJson<FireRecord>(join(this.directory, name)).catch(() => undefined);
      if (record !== undefined && typeof record.fire_id === "string" && `${record.fire_id}.json` === name && typeof record.state === "string") records.push(record);
    }
    return records;
  }

  path(fireId: string): string {
    if (!FIRE_ID.test(fireId)) throw new Error(`Invalid fire id: ${JSON.stringify(fireId)}`);
    return join(this.directory, `${fireId}.json`);
  }
}

async function waitForGate(path: string): Promise<{ close(): Promise<void> }> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    const gate = await acquireAdvisoryGate(path);
    if (gate !== undefined) return gate;
    if (Date.now() >= deadline) throw new Error(`Automation state is locked by another process: ${path}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, LOCK_POLL_MS));
  }
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeJsonAtomically(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await file.writeFile(`${JSON.stringify(value)}\n`);
    await file.sync();
  } finally {
    await file.close();
  }
  try {
    await rename(temporary, path);
  } catch (error: unknown) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function listJson(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).filter((name) => name.endsWith(".json")).sort();
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

async function ensureOwnerOnlyDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}
