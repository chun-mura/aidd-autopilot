# リポジトリごとの設定ファイル `.aidd/autopilot.json` 設計書

**日付**: 2026-11-29
**status**: proposed
**対象 issue**: chun-mura/aidd-autopilot#16 (親: #34)
**前提**: main (ea325f3)。行番号はこの時点のもの。

## 背景

- autopilot の設定はホストの `~/.aidd-autopilot/config.json` 1つだけで、リポジトリごとに変えられるのは workspace のパスとデータ分類だけ。予算 (`max_usd_per_task`・`max_wall_clock_seconds`・`max_attempts`) は全リポジトリ共通 (`apps/controller/src/config.ts:158-160`)。
- 作業の起点と PR の base が食い違っている。
  - workspace は remote の default branch を fetch して作る (`apps/controller/src/main.ts:193-195`, `defaultBranchOf` は `:689`)。
  - PR の base は定数 `GITHUB_PULL_REQUEST_BASE_BRANCH = "main"` (`packages/adapter-github/src/github-issue-source.ts:16`, `:265`)。
  - production の ruleset 検査も `main` を対象にする (`apps/controller/src/main.ts:548-551`)。
  - default branch が `main` 以外のリポジトリでは、別の branch から作った作業を `main` 向けの PR にしてしまう。
- 他のリポジトリで使うための宣言 (setup #17、verify #18、リスク方針 #24) を置く場所がない。

## 目的

- 対象リポジトリが `.aidd/autopilot.json` で、作業の起点と PR の base (`base_branch`) と予算 (`limits`) を宣言できる。
- 作業の起点・PR の base・ruleset の検査対象を、同じ1つの値にそろえる。
- PR の中で設定を書き換えても、その run には効かない。
- 後続の Issue が項目を足せる schema にする。

## 範囲外

- 規模 (`aidd:size-*`) ごとの予算。規模は run の中の triage で決まるため、着手の時点では使えない。要るなら別 Issue にする。
  (後に #52 で `limits.max_usd_by_size` として追加した。着手時ではなく、triage で規模が決まった後に workflow が適用する。)
- verify・リスク方針の項目 (#18・#24)。setup (#17) は依存の準備の設計 (`setup` セクション) で後から足した。
- ruleset の検査が全リポジトリまとめて dispatch を止める今の挙動の変更。
- workflow・prompt の差し替え。

## 決定事項

| 項目 | 決定 | 理由 |
|---|---|---|
| 置き場所と形式 | 対象リポジトリの `.aidd/autopilot.json` | aidd の `.aidd/` 配下の慣習にそろえる。JSON なら既存の ajv で検証でき、パーサーの依存を足さない |
| 読む版 | **default branch** の版だけ | `base_branch` を書くファイルをその branch から読むと循環する。Dependabot の `target-branch` と同じ形。作業ブランチや PR から読まないので、PR が自分の設定を変えられない |
| 読む経路 | controller が GitHub の Contents API で読む | 予算が request を作る前に決まり、今の処理順 (request の作成 → launch の中で workspace の準備) を変えずに済む。controller token の Contents read で足りる |
| ファイルが無いとき | 既定値で動く (base は default branch、limits はホストの値) | 今の利用を壊さず、導入の手間を増やさない |
| ホストの上限を超える値 | 拒否する (丸めない) | 黙って丸めると、宣言した予算と実際の予算が食い違って気づけない |
| 不正な設定の扱い | その Issue を blocked にし、理由をコメントする | 既存の size ラベル衝突 (`packages/core/src/controller.ts:67-84`) と同じ。blocked の Issue は `aidd:run` の一覧から外れるので、他のリポジトリを止め続けない |

### 採らなかった案

- **host が fetch した commit から読む (`git cat-file`)**: 設定と commit が厳密に一致する。ただし workspace の準備が `PreparingRunnerLauncher.launch` の中 (`apps/controller/src/main.ts:121-136`) にあり、「準備 → 設定を読む → request を作る」に組み替える必要がある。ゲートで ruleset を検査する時点で設定が分からない問題も残る。
- **ホストの config にリポジトリごとの節を足す**: 一番簡単だが、リポジトリ側が自分の前提を宣言する土台にならない。

## ファイルの仕様

```json
{
  "schema_version": 1,
  "base_branch": "develop",
  "limits": {
    "max_usd": 5,
    "max_wall_clock_seconds": 3600,
    "max_attempts": 2
  }
}
```

- `schema_version`: 必須。`1` だけ受け入れる。
- `base_branch`: 任意。省略時は default branch。`refs/heads/` を付けない branch 名で、`git check-ref-format --branch` が受け入れる形に限る (`..`、先頭の `-`、制御文字、空白、`~^:?*[\`、末尾の `.lock` と `/` を拒否)。
- `limits`: 任意。各キーも任意で、省略したキーはホストの値を使う。
  - `max_usd`: 0 以上の数。
  - `max_wall_clock_seconds`・`max_attempts`: 1 以上の整数。
  - 各値はホストの対応する値以下でなければならない。等しい値は受け入れる。
- トップレベルと `limits` の未知のキーは拒否する。
- ファイルの大きさは 64 KiB まで。種類は通常のファイルに限り、ディレクトリ・symlink・submodule は不正とする。Contents API は、リポジトリ内の通常のファイルを指す symlink をリンク先の中身として `type: "file"` で返すので、`.aidd/` のディレクトリ一覧で `autopilot.json` の種類も確かめる。
- 文字コードは UTF-8。BOM は不正とする。

## 部品

| 部品 | 場所 | 役割 | 依存 |
|---|---|---|---|
| `repositoryConfigSchema`・`validateRepositoryConfig` | `packages/contracts` | schema の定義と検証。上限との比較はしない | ajv |
| `GitHubRepositoryConfigSource` | `packages/adapter-github` | `GET /repos/{owner}/{repo}` で `default_branch` を、`GET /repos/{owner}/{repo}/contents/.aidd/autopilot.json` (ref なし) でファイル本体と blob sha を取る。404 は「無し」。種類・大きさの検査とデコードまで | 既存の `GitHubTransport` |
| `resolveRepositoryConfig` | `packages/core` (純粋関数) | 入力: ホストの limits、default branch 名、ファイル (無し / 内容と blob sha)。出力: `{ ok: true, base_branch, limits, source: { blob_sha: string \| null } }` または `{ ok: false, errors: string[] }` | contracts |
| `RepositoryConfigSource` port | `packages/core/src/ports.ts` | adapter を controller から切り離す | — |

`resolveRepositoryConfig` は JSON の構文エラー、schema 違反、上限超過を、どのキーがどう不正かが分かる文にして `errors` に入れる。

## 流れ

1. **dispatch ゲート** (`apps/controller/src/main.ts` の tick)
   - 各リポジトリについて `RepositoryConfigSource` で読み、`resolveRepositoryConfig` で解決する。1回の tick で各リポジトリ1回だけ読む。
   - 解決できたリポジトリは、解決した `base_branch` に対して `assertPullRequestRequired` を行う (今の `GITHUB_PULL_REQUEST_BASE_BRANCH` の代わり)。
   - 解決できなかったリポジトリは ruleset の検査を飛ばす。そのリポジトリの Issue は次の手順で blocked になり、dispatch されない。
   - 解決結果の表 (リポジトリ → 解決結果) を、その tick の controller に渡す。
2. **`Controller.start`** (`packages/core/src/controller.ts:168-206`)
   - 解決結果が `ok: false` なら、その Issue を blocked にして、`errors` をコメントする。エラーはリポジトリ由来の文字列を含むので、コメントでは fenced code block の中に置き (中の3つ以上の連続した backtick は1つにする)、メンションやリンクとして効かないようにする。エラーは各200文字・最大10件 (超えた分は `… and N more errors` の1行) に抑える。冪等キーは `repository-config:<repository>:<issue_number>:<blob_sha または none>:<エラー文の sha256 の先頭12文字>` にする (同じ blob でも理由が変われば新しいコメントになる)。
   - `ok: true` なら、`request.limits` と `task_limits` を解決した limits にし、`request.workspace.base_branch` を設定する。RunRecord に `repository_config: { blob_sha, base_branch }` を残す (ファイルが無いときの `blob_sha` は `null`)。
3. **workspace の準備** (`GitWorkspaceManager.prepare` → `prepareBaseBundle`)
   - `defaultBranchOf` の代わりに `request.workspace.base_branch` を fetch する。fetch する ref は `refs/heads/<base_branch>` に限る。
   - `base_branch` が無い古い request では、今の `defaultBranchOf` を使う。
4. **PR の作成**
   - `PullRequestInput` に `base` を足し、controller が `request.workspace.base_branch` を渡す。値が無い古い記録では `"main"` を使う (今の挙動)。
   - `GITHUB_PULL_REQUEST_BASE_BRANCH` は削除する。
5. **retry** (`Controller.retry`)
   - RunRecord に固定した request と `task_limits` を使い、設定を読み直さない。今の挙動と同じ。

## エラーの扱い

| 状況 | 扱い |
|---|---|
| Contents API・Repos API の一時的な失敗 (5xx、通信エラー、レート上限) | 例外として tick を失敗させる。今の GitHub 障害と同じで、次の tick でやり直す |
| 404 (ファイル無し) | 既定値で解決する |
| 403 などの 404 以外のクライアントエラー | 例外として tick を失敗させる。権限不足をファイル無しと取り違えない |
| JSON 構文エラー、schema 違反、上限超過、64 KiB 超過、ファイル以外の種類 | `ok: false`。その Issue を blocked にし、理由をコメントする |
| `base_branch` が存在しない | ruleset の検査で失敗し、今の挙動どおり tick 全体の dispatch が止まる。検査を通った場合も fetch で失敗し、既存の「Runner launch failed」で blocked になる |

## 契約の変更と導入

- `runRequestSchema.workspace` に任意の `base_branch` (空でない文字列) を足す。`schema_version` は 1 のまま (任意項目の追加で、古い request も検証を通る)。
- runner も container の中で request を検証する (`packages/runner/src/runner.ts:365`、`packages/platform-docker/src/staged-runner.ts:823`)。`additionalProperties: false` のため、古い runner image は新しい request を拒否する。**controller の更新と同時に runner image を作り直し、config の digest を更新する。** README の更新手順に書く。
- RunRecord に任意の `repository_config` を足す。無い記録も今までどおり読める。
- `ControllerDependencies` には任意の `repositoryConfig: (repository) => RepositoryConfigResolution` を足す。production の `composeController` は必ず渡す。渡さない組み立て (既存の単体試験や docker 試験の補助) では、ホストの `limits` を使い `base_branch` を付けない、古い request と同じ挙動になる。`ControllerSystem` には必須の `repositoryConfigs` (ゲートが tick ごとに `load()` する) を足す。

## 試験

- `resolveRepositoryConfig` (core の単体)
  - ファイル無し → default branch とホストの limits
  - 各 limit がホストの値と等しい → 受け入れる。少し超える (例: `max_usd` がホストの値 + 0.01) → 拒否し、キー名がエラー文に入る
  - 未知のキー (トップレベル・`limits`)、`schema_version` が 2、不正な branch 名 (`..`、`-x`、`a b`、`x.lock`) → 拒否
- `GitHubRepositoryConfigSource` (adapter の単体、偽の transport)
  - 404 → 無し。403 → 例外
  - base64 のデコード、64 KiB を超える → 不正、`type` が `dir` / `symlink` / `submodule` → 不正
  - Contents API を **ref なし**で呼ぶ
- controller (core の単体)
  - 不正な設定のリポジトリの Issue が blocked になり、runner を起動しない (blocked の Issue は `aidd:run` の一覧から外れるので、次の tick で他の Issue が処理される)
  - 解決した limits と `base_branch` が request・`task_limits`・`repository_config` に入る
  - retry で設定を読み直さない
- 準備と PR (controller アプリの試験と e2e)
  - `prepareBaseBundle` が指定した branch を fetch する (ローカルの remote を使う既存の試験の形)
  - PR の base が `base_branch` になる。`base_branch` の無い古い request で、今の挙動になる
  - ゲートが解決した `base_branch` で ruleset を検査する
- 検証: `npm test`、`npm run typecheck`、`npm run test:e2e`。stage container の起動引数・egress・資格情報の扱いは変えないので、`npm run test:docker` はこの変更では必須にしない。ただし request の schema が変わるため、作り直した runner image で dry-run が通ることを手元で確かめる。

## 完了条件

#16 の完了条件と同じ。

- base branch を `main` 以外にでき、その branch から作業を始め、PR の base になる
- 作業ブランチで設定ファイルを変えても、その run に効かない (default branch からしか読まない)
- ホストの上限を超える値は拒否される
- RunRecord に設定の blob sha が残る
- `npm test` / `npm run typecheck` / `npm run test:e2e` が通る
