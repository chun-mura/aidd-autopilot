# 実 Docker 試験の記録: ハーネス検証 (verify.commands) (2026-11-30)

## 位置づけ

この文書は、Issue #18「リポジトリが宣言した検証コマンドをハーネス側で実行し、結果をモデルに返す」の実装 (PR #68) について、
**実行した手順・結果・試験で見えたこと・未確認の項目**を残す開発側の証拠材料である。適合の判定ではない。
`docs/verification/2026-11-30-split-proposals.md` と同じ形式で、同じ OrbStack 環境で実行した。

## 結論

- `npm run test:docker` を、この変更 (commit `0d5b51c`) の上で実行し、exit 0。19 ファイルすべて成功。
  全体の要約は 97 件成功・1 件 skipped・1 件 todo (計 99 件)。既存の docker 試験の修正は不要だった。
- 追加した `tests/docker/harness-verify.test.ts` で、実コンテナの agent stage について次を確かめた。
  - 宣言した `sh check.sh` を workflow (uid 10001) がモデルを介さずに実行し、1回目は終了コード 1 で失敗した
  - そのコマンドの環境変数には model credential が無かった (あれば `check.sh` は終了コード 3 で失敗する。実際は 1)
  - 失敗した出力 (`HARNESS_MARKER_FAIL`) が修正フェーズのプロンプトに届き、stub claude がそれを見て修正を commit した
  - 2回目の実行が終了コード 0 で通り、run は `succeeded` になって branch が push された
  - 出力の文字列は結果の成果物に出なかった。成果物 `harness_verification` には試行・終了コードなどの構造化データだけが残った
- `/proc` 経由の model credential の可視性は **`PROC_ENVIRON_CREDENTIAL_PROCESSES=1`**。
  コマンドと同じ uid で読める `/proc/<pid>/environ` のうち1つ (起動時の環境に token を持つ workflow のプロセス) が、
  model credential の変数名を含んでいた。README と CLAUDE.md の記述 (環境変数には入らないが、同じ uid なら `/proc` から読める。
  モデルの Bash も同じ) と一致する。この値は記録するだけで、試験の合否には使っていない。
- 実モデルでの修正の質と、実 GitHub での PR 本文 (「## 検証」節) の表示は未確認 (末尾「未確認」)。

## 実行環境

| 項目 | 値 | 取得方法 |
|---|---|---|
| macOS | 26.7.3 | `sw_vers -productVersion` |
| OrbStack | 2.2.5 (2020500) | `orbctl version` |
| Docker server / client | 29.8.2 / 29.8.2 | `docker version` |
| Node.js (ホスト) | v22.23.5 | `node -v` |
| runner image | `sha256:7e9eb8ef1f0e3af11e78dc125f8efa2a434e0e56c39bbf2656695afc8ea7422e` | `scripts/build-image.sh` の出力 |
| proxy image | `sha256:2324eaabe01b8918a3794cbe4b91ed4285d4d7303751bbc08a4c9127821410bb` | `scripts/build-image.sh` の出力 |
| 試験したコード | `0d5b51c` (branch `feat/harness-verify`、起点 `4acf3e0` = origin/main、PR #62・#63・#64・#65・#66・#67・#69・#70・#71 のマージ後) | `git rev-parse HEAD` |

## 実行したコマンドと結果

| # | コマンド | 結果 | 備考 |
|---|---|---|---|
| 1 | `scripts/build-image.sh` | exit 0 | runner と proxy を作り直した |
| 2 | `AIDD_DOCKER_TESTS=1 CI=true npx vitest run --workspace vitest.workspace.ts --project docker --no-file-parallelism tests/docker/harness-verify.test.ts` | 1回目失敗、修正後 1 件成功 | 1回目は試験側の誤り (下記)。`PROC_ENVIRON_CREDENTIAL_PROCESSES=1` |
| 3 | `npm run test:docker` | exit 0、19 files、97 passed / 1 skipped / 1 todo | 全体 |
| 4 | `npm run typecheck` / `npm test` / `npm run test:e2e` | 通過 / 63 files 1137 passed / 8 files 64 passed | `npm test` の初回は負荷で git を使う2件が 5 秒の timeout に当たり、単独の再実行で通過 |

## 追加した docker 試験

- `tests/docker/fixtures/harness-verify/`: 試験用のリポジトリ。`check.sh` は `state.txt` が `fixed` になるまで終了コード 1 で失敗し、
  環境変数に model credential があれば終了コード 3 で失敗する。あわせて、読める `/proc/*/environ` のうち model credential の
  変数名を含むものの数を `PROC_ENVIRON_CREDENTIAL_PROCESSES=<n>` として出力する (値は出さない)
- `tests/docker/fixtures/harness-claude/`: claude CLI の代役。各 phase で1つ commit し、修正フェーズ (プロンプトに
  `<UNTRUSTED_VERIFICATION_OUTPUT>` の区切りがある) でだけ `state.txt` を直し、出力が届いたかと `/proc` の数を commit する。モデルには接続しない
- `tests/docker/harness-verify.test.ts`: `verify: { commands: ["sh check.sh"], timeout_seconds: 60 }` の run を staged runner で流す

## 試験で見えたこと

- 1回目の単独実行は `runner_infrastructure` (`At least one egress domain is required`) で失敗した。試験の deps stage の allowlist を
  空にしていたためで、ほかの docker 試験と同じ `registry.npmjs.org` を渡して直した (コードの変更ではない)
- `/proc` の数は 1 だった。runner の親 (root) のプロセスは uid 10001 からは読めず、数に入っていない。claude の子プロセスは
  修正フェーズの間にだけ存在するので、ハーネスのコマンドの実行中には数に入らない

## 未確認

- 実モデルが、渡された出力から実際に原因を直せるか (この試験の stub は出力を見て固定の修正をするだけ)
- 実 GitHub の PR 本文で「## 検証」節がどう表示されるか (単体試験で文字列は固定している)
- 実リポジトリの重い検証コマンド (数分かかる試験) での、wall-clock の打ち切りと再実行の振る舞い
