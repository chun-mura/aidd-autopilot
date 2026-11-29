import { readFile } from "node:fs/promises";

/**
 * Reads the design-lane criteria from aidd's issue-implement SKILL.md, section "3. レーン判定".
 * The criteria are the first run of bullets after that heading. The design-lane and direct-lane
 * steps below them are not returned, so triage never receives instructions to execute them.
 */
export class DesignCriteriaError extends Error {
  readonly code = "design_criteria_unavailable";

  constructor() {
    super("design_criteria_unavailable");
    this.name = "DesignCriteriaError";
  }
}

const sectionHeading = "## 3. レーン判定";

export async function loadDesignLaneCriteria(path: string): Promise<string> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new DesignCriteriaError();
  }
  const bullets = extractBullets(text);
  if (bullets.length === 0) throw new DesignCriteriaError();
  return bullets.join("\n");
}

function extractBullets(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const start = lines.indexOf(sectionHeading);
  if (start < 0) return [];

  const bullets: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("- ")) {
      bullets.push(line);
    } else if (bullets.length > 0) {
      break;
    } else if (line.startsWith("## ")) {
      break;
    }
  }
  return bullets;
}
