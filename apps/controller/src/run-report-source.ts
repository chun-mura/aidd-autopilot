import { join } from "node:path";
import { validateRunEvent, type RunEvent } from "@aidd-autopilot/contracts";
import { readVerifiedRunArtifact, type RunRecord } from "@aidd-autopilot/core";
import { inReportWindow, isTerminalRunState, type ReportRun } from "./run-report.js";

const EVENTS_FILE = "events.ndjson";
const SAFE_EXECUTION_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/**
 * Pairs each in-window record with the events of its executions. Events are read only for terminal
 * runs, and only through readVerifiedRunArtifact: the artifact directory must pass the same manifest,
 * digest, and size checks the controller applies when it ingests a result. Any failure marks the run's
 * events unavailable instead of reading the file another way.
 */
export async function loadReportRuns(options: {
  records: readonly RunRecord[];
  artifactRoot: string;
  since: Date;
  until: Date;
}): Promise<ReportRun[]> {
  const runs: ReportRun[] = [];
  for (const record of options.records) {
    if (!inReportWindow(record, options.since, options.until)) continue;
    if (!isTerminalRunState(record.state)) {
      runs.push({ record });
      continue;
    }
    const events = await readExecutionEvents(options.artifactRoot, record);
    runs.push(events === undefined ? { record, eventsUnavailable: true } : { record, events });
  }
  return runs;
}

async function readExecutionEvents(artifactRoot: string, record: RunRecord): Promise<RunEvent[] | undefined> {
  const recorded = Array.isArray(record.execution_ids) ? record.execution_ids : [record.run_id];
  if (recorded.length === 0 || !recorded.every((id) => typeof id === "string" && SAFE_EXECUTION_ID.test(id))) return undefined;
  const events: RunEvent[] = [];
  for (const executionId of recorded) {
    let bytes: Buffer | undefined;
    try {
      bytes = await readVerifiedRunArtifact(join(artifactRoot, executionId), executionId, EVENTS_FILE);
    } catch {
      return undefined;
    }
    if (bytes === undefined) return undefined;
    for (const line of bytes.toString("utf8").split("\n")) {
      if (line.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        return undefined;
      }
      const validated = validateRunEvent(parsed);
      if (!validated.ok || validated.value.run_id !== executionId) return undefined;
      events.push(validated.value);
    }
  }
  return events;
}
