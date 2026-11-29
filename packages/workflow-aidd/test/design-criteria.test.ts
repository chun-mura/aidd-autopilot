import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DesignCriteriaError, loadDesignLaneCriteria } from "../src/design-criteria.js";

const vendoredSkill = fileURLToPath(new URL("../../../image/vendor/aidd/skills/issue-implement/SKILL.md", import.meta.url));

// Snapshot of the design-lane criteria in aidd's issue-implement SKILL.md section 3.
// Changing these lines changes what triage decides, so the update is a human review step.
const expectedCriteria = [
  "- スキーマ変更 (DB・API・永続化するデータ形式)",
  "- エントリポイントの追加 (新しい API エンドポイント・CLI コマンド・ジョブ・イベントの受け口)",
  "- 認可の追加・変更",
  "- 新しい画面",
  "- 採否の判断が残る (実装方式の候補が複数あり、どれを採るかで後戻りの費用が変わる)",
  "- 触るファイル数が多い (目安: `/aidd:issue-split` と同じ5ファイル超)",
].join("\n");

describe("loadDesignLaneCriteria", () => {
  it("returns the vendored aidd design-lane criteria as a snapshot", async () => {
    expect(await loadDesignLaneCriteria(vendoredSkill)).toBe(expectedCriteria);
  });

  it("stops at the first non-bullet line after the list, so the design-lane steps are not included", async () => {
    const text = await loadDesignLaneCriteria(vendoredSkill);

    expect(text).not.toContain("設計レーン");
    expect(text).not.toContain("直行レーン");
  });

  it("reads only the bullets under the section heading", async () => {
    const dir = await mkdtemp(join(tmpdir(), "criteria-"));
    const path = join(dir, "SKILL.md");
    await writeFile(path, [
      "- not a criterion, before the heading",
      "## 2. その他",
      "- also not a criterion",
      "## 3. レーン判定",
      "次のどれかに当たれば設計レーン。",
      "",
      "- 認可の追加・変更",
      "- 新しい画面",
      "",
      "- after a blank line, not included",
    ].join("\n"));

    expect(await loadDesignLaneCriteria(path)).toBe("- 認可の追加・変更\n- 新しい画面");
  });

  it("throws DesignCriteriaError when the file does not exist", async () => {
    await expect(loadDesignLaneCriteria("/nonexistent/SKILL.md")).rejects.toBeInstanceOf(DesignCriteriaError);
  });

  it("throws DesignCriteriaError when the section heading is missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "criteria-"));
    const path = join(dir, "SKILL.md");
    await writeFile(path, "## 1. 別の節\n- 認可の追加・変更\n");

    await expect(loadDesignLaneCriteria(path)).rejects.toMatchObject({ code: "design_criteria_unavailable" });
  });

  it("throws DesignCriteriaError when the section has no bullets", async () => {
    const dir = await mkdtemp(join(tmpdir(), "criteria-"));
    const path = join(dir, "SKILL.md");
    await writeFile(path, "## 3. レーン判定\n本文だけで箇条書きが無い\n");

    await expect(loadDesignLaneCriteria(path)).rejects.toBeInstanceOf(DesignCriteriaError);
  });
});
