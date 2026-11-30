import { latestSlotAtOrBefore, parseCron } from "./cron.js";
import type { AutomationDiscardCode } from "./notifications.js";

/**
 * Automations: Issues the controller opens by itself, declared in a repository's default-branch config. The
 * functions here are pure: the AutomationScheduler feeds them the declaration, the saved state, and what it
 * read from GitHub, and stores what they return.
 */

export type AutomationTrigger = { kind: "schedule"; cron: string } | { kind: "ci_failure"; workflows: string[] };

export interface ResolvedAutomation {
  id: string;
  trigger: AutomationTrigger;
  /** Absent: the Issue is opened without a preflight. */
  preflight?: { commands: string[]; timeout_seconds: number };
  issue: { title_template: string; body_template: string };
  limits: { max_fires_per_hour: number; max_concurrent: number; max_usd?: number };
}

/** One completed workflow run on the base branch, as the GitHub Actions API reports it. */
export interface WorkflowRunSummary {
  id: number;
  /** The workflow's name. */
  name: string;
  conclusion: string | null;
  head_sha: string;
}

export type TriggerData =
  | { kind: "schedule"; automation_id: string; slot: string }
  | {
    kind: "ci_failure";
    automation_id: string;
    workflow: string;
    run_id: number;
    run_url: string;
    head_sha: string;
    conclusion: string;
    failed_jobs: string[];
  };

export type DiscardReason = AutomationDiscardCode;

export interface DiscardEntry {
  at: string;
  reason: DiscardReason;
  trigger_key?: string;
  fire_id?: string;
  /** Controller-written text only: an exit code and a sanitized, size-bounded output tail. */
  detail?: string;
}

/** What the controller remembers about one automation, under its data directory. */
export interface AutomationState {
  schema_version: 1;
  repository: string;
  automation_id: string;
  /** The last scheduled time that was handled (fired, discarded, or skipped as stale). */
  last_slot?: string;
  /** Per workflow, the last workflow run id that was handled. */
  last_ci_run_ids?: Record<string, number>;
  /** When fires happened in the last hour. */
  fires: string[];
  /** The most recent discarded fires, newest last. */
  discarded: DiscardEntry[];
  last_fire?: { at: string; fire_id: string; trigger_key: string };
}

export const MAX_DISCARD_ENTRIES = 50;
const HOUR_MS = 60 * 60 * 1000;

/** Fails the ci_failure trigger: anything else (success, cancelled, skipped, neutral) does not open an Issue. */
const FAILING_CONCLUSIONS: ReadonlySet<string> = new Set(["failure", "timed_out"]);

/** Template names each trigger fills. Anything else in `{{...}}` is a configuration error. */
export const TEMPLATE_NAMES: Readonly<Record<AutomationTrigger["kind"], readonly string[]>> = {
  schedule: ["automation_id", "slot"],
  ci_failure: ["automation_id", "workflow", "run_id", "run_url", "head_sha", "conclusion", "failed_jobs"],
};

export const MAX_FAILED_JOBS = 10;
export const MAX_JOB_NAME_LENGTH = 100;
const MAX_TITLE_LENGTH = 256;

/** A brand-new state for an automation seen for the first time. Nothing fires from it. */
export function initialAutomationState(input: {
  repository: string;
  automation: ResolvedAutomation;
  now: Date;
  ciRuns: readonly WorkflowRunSummary[];
}): AutomationState {
  const state: AutomationState = { schema_version: 1, repository: input.repository, automation_id: input.automation.id, fires: [], discarded: [] };
  const trigger = input.automation.trigger;
  if (trigger.kind === "schedule") {
    const slot = latestSlotAtOrBefore(parseCron(trigger.cron), input.now);
    return slot === undefined ? state : { ...state, last_slot: slot.toISOString() };
  }
  const ids: Record<string, number> = {};
  for (const workflow of trigger.workflows) {
    const newest = newestRun(input.ciRuns, workflow);
    if (newest !== undefined) ids[workflow] = newest.id;
  }
  return { ...state, last_ci_run_ids: ids };
}

export type TriggerDecision =
  /** Nothing to do. `state` may still record newly seen workflow runs. */
  | { kind: "none"; state: AutomationState }
  /** The newest slot is older than the catch-up window: it is handled without firing. */
  | { kind: "stale"; state: AutomationState; trigger_key: string }
  /**
   * A fire is due. `advanced` is the state once it is handled (fired or discarded by a limit). `waiting` is the
   * state to keep when it must wait for a free slot, so the next tick decides it again.
   */
  | { kind: "fire"; trigger: TriggerData; trigger_key: string; advanced: AutomationState; waiting: AutomationState };

export function decideTrigger(input: {
  repository: string;
  automation: ResolvedAutomation;
  state: AutomationState;
  now: Date;
  catchUpWindowMinutes: number;
  ciRuns: readonly WorkflowRunSummary[];
}): TriggerDecision {
  const { automation, state, now } = input;
  const trigger = automation.trigger;
  if (trigger.kind === "schedule") {
    const slot = latestSlotAtOrBefore(parseCron(trigger.cron), now);
    if (slot === undefined) return { kind: "none", state };
    const slotIso = slot.toISOString();
    if (state.last_slot !== undefined && Date.parse(state.last_slot) >= slot.getTime()) return { kind: "none", state };
    const advanced = { ...state, last_slot: slotIso };
    const triggerKey = `schedule:${slotIso}`;
    if (now.getTime() - slot.getTime() > input.catchUpWindowMinutes * 60_000) return { kind: "stale", state: advanced, trigger_key: triggerKey };
    return {
      kind: "fire",
      trigger: { kind: "schedule", automation_id: automation.id, slot: slotIso },
      trigger_key: triggerKey,
      advanced,
      waiting: state,
    };
  }

  const ids = { ...state.last_ci_run_ids };
  let chosen: { workflow: string; run: WorkflowRunSummary } | undefined;
  for (const workflow of trigger.workflows) {
    const newest = newestRun(input.ciRuns, workflow);
    if (newest === undefined) continue;
    const last = ids[workflow];
    // A workflow added to the declaration later starts from its newest run, like a new automation.
    if (last === undefined) {
      ids[workflow] = newest.id;
      continue;
    }
    if (newest.id <= last) continue;
    const failing = newest.conclusion !== null && FAILING_CONCLUSIONS.has(newest.conclusion);
    if (!failing) ids[workflow] = newest.id;
    // One fire per automation per tick. Another failing workflow stays unhandled for the next tick.
    else if (chosen === undefined) chosen = { workflow, run: newest };
  }
  const waiting = { ...state, last_ci_run_ids: ids };
  if (chosen === undefined) return { kind: "none", state: waiting };
  return {
    kind: "fire",
    trigger: {
      kind: "ci_failure",
      automation_id: automation.id,
      workflow: chosen.workflow,
      run_id: chosen.run.id,
      run_url: `https://github.com/${input.repository}/actions/runs/${chosen.run.id}`,
      head_sha: /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(chosen.run.head_sha) ? chosen.run.head_sha : "unknown",
      conclusion: chosen.run.conclusion ?? "unknown",
      failed_jobs: [],
    },
    trigger_key: `ci:${chosen.workflow}:${chosen.run.id}`,
    advanced: { ...waiting, last_ci_run_ids: { ...ids, [chosen.workflow]: chosen.run.id } },
    waiting,
  };
}

/** The newest run of one workflow. Run ids grow over time, so the largest id is the newest. */
function newestRun(runs: readonly WorkflowRunSummary[], workflow: string): WorkflowRunSummary | undefined {
  let newest: WorkflowRunSummary | undefined;
  for (const run of runs) {
    if (run.name !== workflow) continue;
    if (newest === undefined || run.id > newest.id) newest = run;
  }
  return newest;
}

/** Fires in the hour before `now`. */
export function recentFires(state: AutomationState, now: Date): string[] {
  return state.fires.filter((at) => {
    const time = Date.parse(at);
    return !Number.isNaN(time) && now.getTime() - time < HOUR_MS && time <= now.getTime();
  });
}

export function withDiscard(state: AutomationState, entry: DiscardEntry): AutomationState {
  return { ...state, discarded: [...state.discarded, entry].slice(-MAX_DISCARD_ENTRIES) };
}

export function withFire(state: AutomationState, input: { at: Date; fire_id: string; trigger_key: string }): AutomationState {
  const at = input.at.toISOString();
  return {
    ...state,
    fires: [...recentFires(state, input.at), at],
    last_fire: { at, fire_id: input.fire_id, trigger_key: input.trigger_key },
  };
}

/** Every `{{...}}` in a template must be `{{trigger.<name>}}` with a name the trigger fills. Returns the errors. */
export function templateErrors(template: string, kind: AutomationTrigger["kind"], path: string): string[] {
  const errors: string[] = [];
  const allowed = TEMPLATE_NAMES[kind];
  for (const match of template.matchAll(/\{\{([^{}]*)\}\}/g)) {
    const name = /^trigger\.([a-z_]+)$/.exec(match[1]!.trim())?.[1];
    if (name === undefined || !allowed.includes(name)) {
      errors.push(`${path} uses an unknown name ${JSON.stringify(match[0].slice(0, 60))}; allowed: ${allowed.map((entry) => `{{trigger.${entry}}}`).join(", ")}`);
    }
  }
  const stripped = template.replace(/\{\{[^{}]*\}\}/g, "");
  if (stripped.includes("{{") || stripped.includes("}}")) errors.push(`${path} has an unbalanced {{ or }}`);
  return errors;
}

/**
 * The Issue the controller opens for a fire. Only the repository owner's templates and structured values the
 * controller read from GitHub reach it, and every value is escaped: no newline, no control or invisible
 * character, no Markdown or HTML markup, and no @mention.
 */
export function renderAutomationIssue(automation: ResolvedAutomation, trigger: TriggerData): { title: string; body: string } {
  const values = triggerValues(trigger);
  const title = automation.issue.title_template.replace(/\{\{\s*trigger\.([a-z_]+)\s*\}\}/g, (_match, name: string) => escapeTitleValue(values[name] ?? ""));
  const body = automation.issue.body_template.replace(/\{\{\s*trigger\.([a-z_]+)\s*\}\}/g, (_match, name: string) => escapeBodyValue(values[name] ?? ""));
  const facts = Object.entries(values).map(([name, value]) => `- ${name}: ${escapeBodyValue(value)}`).join("\n");
  return {
    title: cleanLine(title).slice(0, MAX_TITLE_LENGTH),
    body: `${body}\n\n---\nautomation \`${automation.id}\` (${trigger.kind})\n\n${facts}`,
  };
}

function triggerValues(trigger: TriggerData): Record<string, string> {
  if (trigger.kind === "schedule") return { automation_id: trigger.automation_id, slot: trigger.slot };
  return {
    automation_id: trigger.automation_id,
    workflow: trigger.workflow,
    run_id: String(trigger.run_id),
    run_url: trigger.run_url,
    head_sha: trigger.head_sha,
    conclusion: trigger.conclusion,
    failed_jobs: trigger.failed_jobs.join(", "),
  };
}

/** Job names are untrusted text: kept to MAX_FAILED_JOBS names of at most MAX_JOB_NAME_LENGTH characters. */
export function boundJobNames(names: readonly string[]): string[] {
  return names.slice(0, MAX_FAILED_JOBS).map((name) => cleanLine(name).slice(0, MAX_JOB_NAME_LENGTH)).filter((name) => name.length > 0);
}

/** Removes control characters (newlines become spaces) and invisible formatting characters, then trims. */
function cleanLine(text: string): string {
  return text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .replace(/[​-‏‪-‮⁠-⁩﻿\u{e0000}-\u{e007f}]/gu, "")
    .replace(/ {2,}/g, " ")
    .trim();
}

/** Markdown and HTML are neutralized: entities for & < > @, backslashes for the inline markup characters. */
export function escapeBodyValue(value: string): string {
  // Backslashes first, so the entities written after them are not escaped themselves.
  return cleanLine(value)
    .replace(/([\\`*_[\]#|~!])/g, "\\$1")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/@/g, "&#64;");
}

/** A title is plain text: only letters, digits, and a few separators survive; anything else becomes `_`. */
export function escapeTitleValue(value: string): string {
  return cleanLine(value).replace(/[^\p{L}\p{N} ._:/()+,=#-]/gu, "_");
}

export type FireState = "queued" | "preflight" | "creating" | "issue_created" | "skipped" | "stopped" | "failed";

const TERMINAL_FIRE_STATES: ReadonlySet<FireState> = new Set(["issue_created", "skipped", "stopped", "failed"]);

export function isTerminalFire(state: FireState): boolean {
  return TERMINAL_FIRE_STATES.has(state);
}

/** Fire ids carry this prefix, so a worker can tell a fire from a run by its id alone. */
export const FIRE_ID_PREFIX = "fire-";

export function isFireId(id: string): boolean {
  return id.startsWith(FIRE_ID_PREFIX);
}

/**
 * One decided fire. The tick writes it `queued`; its worker runs the preflight and opens the Issue. It holds a
 * slot until it is terminal. Everything the worker needs is pinned here, so a config change after the tick
 * does not change what this fire does.
 */
export interface FireRecord {
  fire_id: string;
  repository: string;
  automation_id: string;
  state: FireState;
  created_at: string;
  state_changed_at: string;
  trigger_key: string;
  trigger: TriggerData;
  base_branch: string;
  preflight?: { commands: string[]; timeout_seconds: number };
  issue: { title: string; body: string };
  issue_number?: number;
  /** Why a fire ended without an Issue. Controller-written text only. */
  outcome?: string;
}
