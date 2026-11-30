import { type HarnessVerification, type RunRequest, validateHarnessVerification } from "@aidd-autopilot/contracts";

export type VerificationSection = { ok: true; text: string } | { ok: false; reason: string };

const HEADING = "## 検証";

/**
 * The fixed-format "検証" section the controller appends to every pull request body. It is composed from the
 * pinned request (the declared commands) and the structured `harness_verification` artifact (exit codes and
 * durations); command output is never copied in. A run that declared commands publishes only when the last
 * recorded run passed every declared command in order, whatever the model reported.
 */
export function verificationSection(verify: RunRequest["verify"], artifact: string | undefined): VerificationSection {
  if (verify === undefined) {
    return {
      ok: true,
      text: [
        HEADING,
        "",
        "ハーネス検証は宣言されていません (`.aidd/autopilot.json` に `verify.commands` がありません)。この PR の検証結果はモデルの自己申告だけです。",
      ].join("\n"),
    };
  }
  if (artifact === undefined) return { ok: false, reason: "harness_verification artifact is missing" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(artifact) as unknown;
  } catch {
    return { ok: false, reason: "harness_verification artifact is not JSON" };
  }
  const validated = validateHarnessVerification(parsed);
  if (!validated.ok) return { ok: false, reason: "harness_verification artifact does not match its schema" };
  const runs = validated.value.runs;
  if (!runs.every((run, index) => run.attempt === index + 1 && run.commands.every((entry, position) => entry.command === verify.commands[position]))) {
    return { ok: false, reason: "harness_verification does not match the declared commands" };
  }
  const last = runs[runs.length - 1]!;
  if (last.commands.length !== verify.commands.length || !last.commands.every(passed)) {
    return { ok: false, reason: "the declared commands did not all exit 0" };
  }
  const earlier = runs.slice(0, -1).map((run) => {
    const failed = run.commands.find((entry) => !passed(entry));
    return failed === undefined
      ? `- ${run.attempt} 回目: すべて成功 (その後のコミットのため再実行)`
      : `- ${run.attempt} 回目: ${codeSpan(failed.command)} が${failure(failed)}`;
  });
  return {
    ok: true,
    text: [
      HEADING,
      "",
      `ハーネスが \`.aidd/autopilot.json\` の \`verify.commands\` を順に実行し、すべて終了コード 0 で終わりました (${last.attempt} 回目の実行)。`,
      "",
      ...last.commands.map((entry) => `- ${codeSpan(entry.command)}: 成功 (${seconds(entry.duration_ms)})`),
      ...(earlier.length === 0 ? [] : ["", "それまでの実行:", ...earlier]),
    ].join("\n"),
  };
}

type CommandEntry = HarnessVerification["runs"][number]["commands"][number];

function passed(entry: CommandEntry): boolean {
  return entry.exit_code === 0 && !entry.timed_out;
}

function failure(entry: CommandEntry): string {
  return entry.timed_out ? "時間切れで停止" : `終了コード ${String(entry.exit_code)} で失敗`;
}

function seconds(milliseconds: number): string {
  return `${(milliseconds / 1000).toFixed(1)} 秒`;
}

/** An inline code span that holds any backticks in the command. Commands carry no control characters. */
function codeSpan(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  const padded = text.startsWith("`") || text.endsWith("`") ? ` ${text} ` : text;
  return `${fence}${padded}${fence}`;
}
