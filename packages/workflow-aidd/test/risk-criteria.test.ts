import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadRiskCriteria, RiskCriteriaError } from "../src/risk-criteria.js";

const vendoredSkill = fileURLToPath(new URL("../../../image/vendor/aidd/skills/autonomous-review/SKILL.md", import.meta.url));

// Snapshot of the high-risk areas in aidd's autonomous-review SKILL.md, section "リスク別の最終判定".
// Changing them changes how pull requests are classified, so the update is a human review step.
const expectedCriteria = "認証・認可・秘密情報・暗号、決済・課金、DBスキーマまたはデータ移行、外部公開APIの破壊的変更、"
  + "インフラ権限・デプロイ・CI権限、依存関係の大幅更新、ロールバック不能な変更、UIの見た目・操作感など人間の体験確認が必要な変更";

async function skillFile(lines: string[]): Promise<string> {
  const path = join(await mkdtemp(join(tmpdir(), "risk-criteria-")), "SKILL.md");
  await writeFile(path, lines.join("\n"));
  return path;
}

describe("loadRiskCriteria", () => {
  it("returns the vendored aidd high-risk areas as a snapshot", async () => {
    expect(await loadRiskCriteria(vendoredSkill)).toBe(expectedCriteria);
  });

  it("returns only the list of the first paragraph, not the approval rules after it", async () => {
    const text = await loadRiskCriteria(vendoredSkill);

    expect(text).not.toContain("auto_merge_eligible");
    expect(text).not.toContain("human_required");
  });

  it("fails when the section, its paragraph, or the file is missing", async () => {
    await expect(loadRiskCriteria(await skillFile(["## 別の節", "次を検査する: 認証"]))).rejects.toBeInstanceOf(RiskCriteriaError);
    await expect(loadRiskCriteria(await skillFile(["## リスク別の最終判定", "", "## 次の節"]))).rejects.toBeInstanceOf(RiskCriteriaError);
    await expect(loadRiskCriteria(await skillFile(["## リスク別の最終判定", "コロンの無い段落"]))).rejects.toBeInstanceOf(RiskCriteriaError);
    await expect(loadRiskCriteria("/nonexistent/SKILL.md")).rejects.toBeInstanceOf(RiskCriteriaError);
  });
});
