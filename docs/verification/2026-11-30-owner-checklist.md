# 所有者の作業手順: デプロイと実機での確認 (2026-11-30)

## 位置づけ

2026-11-30 に PR #57〜#83 で、親 Issue #34 の子 Issue のコードはすべて main に入った。開いたまま残っている
#19・#22・#30・#3・#20 は、所有者がデプロイし、実 GitHub・実モデル・Linux の実機で確かめないと閉じられない。
この文書は、その作業を上から順に進めるための手順である。結果は各 Issue の verification 文書に追記する (各節の「記録先」)。

- コマンド・キー・フラグは、この文書を書いた時点の main (`417eccc`) のコード・README・CLAUDE.md・`scripts/` で存在を確かめた。
  確かめられなかったものには **未確認** と書いた
- `<...>` は自分の値に置き換える。`~/.aidd-autopilot/config.json` は `init` の既定の置き場所 (違う場所なら読み替える)。
  `<data_directory>` は config の `data_directory`
- 記録に token・秘密鍵・Webhook の URL・ホームディレクトリの絶対パスを書かない。追記した文書は commit 前に
  `scripts/check-home-paths.sh` を通す (ステージした内容を検査する)

## 1. 前提と順序

### 前提

- controller を動かすホストは、今の版 (PAT 2本の config) で sandbox の run を回していた macOS。Docker (OrbStack)、Node.js 22 以上、
  `jq`・`python3`・`gh` が入っている (README「前提」)
- 実機の確認は sandbox リポジトリ `chun-mura/aidd-autopilot-sandbox` で行う
  - public のまま使う。GitHub Free の個人アカウントでは private に ruleset が効かず、dispatch の検査で止まるため
  - default branch は `main`、作業の base は `develop` (`main` の `.aidd/autopilot.json` が `"base_branch": "develop"`)
  - 今の `.aidd/autopilot.json` は `limits.max_usd: 3`。host の `max_usd_per_task` を 6 に上げても、sandbox の1 run は 3 USD までになる
  - ruleset `require-pr` (`main`・`develop`、bypass actor なし) は今は承認数 0
  - `develop` に GitHub Actions の workflow は無い (#23 の確認で足す。4.2 節)
  - open の PR #11・#13 は所有者のレビュー待ち。この作業ではレビュー・close・merge しない (新しい版が台帳を作っていない PR なので、
    follow-up run の対象にもならない)
- 新しい版の controller は、config に旧キー `controller_github_token`・`runner_github_token`・`runner_github_token_expires_at` があると
  `unknown configuration key` で読み込みを拒否する (`apps/controller/src/config.ts` の `KNOWN_KEYS`)。コードを更新したら、
  config を直すまで `status`・`stop` も動かない。このため config の書き換えとコードの更新を続けて行う

### 順序

| 段階 | 内容 | 節 |
|---|---|---|
| A | 旧版のまま: 進行中の run が無いことを確かめ、config と digest を控え、watcher を止める | 2.1 |
| B | GitHub App を作り、Actions: Read を含めて install し、秘密鍵を置く | 2.2 |
| C | コードを更新して controller をビルドし、config を新しい形に書き換える | 2.3・2.4 |
| D | image を作り直し、digest を config に書き、`verify-images` を通す | 2.5 |
| E | sandbox の base branch の ruleset で承認数を 1 以上にする | 2.6 |
| F | `doctor` を NG なしにし、`dry-run` を通し、watcher を入れ直す | 2.7・2.8 |
| G | Issue ごとの確認: #19 → #22 (と #23 の残り) → #3 → #30。#20 は Linux ホストで並行してよい | 3〜7 |
| H | 決めることを決め、全部閉じたら #34 を閉じる | 8・10 |

#22 の確認は #19 の確認で作った PR を使う。#30 の知見の提案は成功した run でしか動かないので、
#3 の run の前に有効にしておくと、#3 の run が #30 の材料にもなる (6.1 節)。ロールバックと緊急停止は 9 節。

## 2. デプロイ

### 2.1 旧版のまま確かめて控える

旧版の controller で、未完了の run が無いことを確かめる。表に `queued`・`starting`・`running`・`collecting`・`retry_wait` の run が
あれば、終わるのを待つ。

```bash
bin/aidd-autopilot controller status
```

ロールバック用に、今の config と image の digest を控える。`cp -p` は mode 0600 を保つ。控えには秘密が入るので、
リポジトリの中に置かない。

```bash
CONFIG="$HOME/.aidd-autopilot/config.json"
cp -p "$CONFIG" "$CONFIG.backup-$(date -u +%Y%m%dT%H%M%SZ)"
jq -r '.runner_image, .proxy_image' "$CONFIG"
```

更新の途中で tick が動かないように、LaunchAgent を止める (plist の置き場所は `scripts/install-launchd.sh` が書く場所)。
2.8 節の `scripts/install-launchd.sh` が読み込み直す。

```bash
launchctl unload "$HOME/Library/LaunchAgents/com.aidd-autopilot.watcher.plist"
```

### 2.2 GitHub App を作る

README「GitHub App」の手順どおりに作る。要点:

1. Settings → Developer settings → GitHub Apps → New GitHub App。Webhook の Active を外す。Callback URL は空。
   "Where can this GitHub App be installed?" は "Only on this account"
2. repository permission は次の6つだけ。他の権限と event は付けない。**Workflows は付けない**

   | 権限 | レベル |
   |---|---|
   | Issues | Read and write |
   | Pull requests | Read and write |
   | Contents | Read and write |
   | Administration | Read and write |
   | Actions | Read |
   | Metadata | Read |

3. App ID を控え、"Generate a private key" で秘密鍵 (PEM) をダウンロードする
4. 秘密鍵を owner-only で置き、ダウンロードした元を消す (controller は symlink・group / other が読める鍵・他人の鍵を拒否する):

   ```bash
   install -m 600 ~/Downloads/<app-name>.*.private-key.pem ~/.aidd-autopilot/github-app.pem
   rm ~/Downloads/<app-name>.*.private-key.pem
   ```

5. "Install App" から `chun-mura` に install し、"Only select repositories" で対象リポジトリ (sandbox と、autopilot に任せる他のリポジトリ) だけを選ぶ。
   install の画面で権限 (Actions: Read を含む) を承認する
6. install 後の URL `https://github.com/settings/installations/<id>` の数字が installation id
7. sandbox の ruleset `require-pr` の bypass actor に App を**入れない** (入れると release gate が dispatch を拒否する)

App を先に作って後から権限を足した場合は、installation 側で新しい権限を承認するまで controller の token の発行が HTTP 422 で失敗する。
`doctor` の `github_app_token:<owner>` がそのエラーと直し方を出す。

### 2.3 コードを更新して controller をビルドする

controller を動かしている checkout で:

```bash
git switch main
git pull --ff-only
npm ci
npm --prefix apps/controller run build
```

### 2.4 config を書き換える

キーの意味は README「設定項目 (config.json)」。旧 PAT の3キーを消し、`github_app` を足し、予算の値を変える。
`budgets` の数値は例 (README の例と同じ)。自分の上限に置き換える。既に `budgets` を書いていれば、その値を見直す。

```bash
CONFIG="$HOME/.aidd-autopilot/config.json"
tmp="$(mktemp "$(dirname "$CONFIG")/.config.XXXXXX")"
jq --argjson app_id <App ID> \
   --arg key "$HOME/.aidd-autopilot/github-app.pem" \
   --arg owner chun-mura \
   --argjson installation <installation id> '
  del(.controller_github_token, .runner_github_token, .runner_github_token_expires_at)
  | .github_app = {app_id: $app_id, private_key_path: $key, installations: {($owner): $installation}}
  | .max_usd_per_task = 6
  | .knowledge_proposals = false
  | .budgets = {daily_usd: 20, monthly_usd: 300, automation: {daily_usd: 5}}
' "$CONFIG" > "$tmp" && chmod 600 "$tmp" && mv "$tmp" "$CONFIG"
```

| キー | 値 | 理由 |
|---|---|---|
| `github_app.app_id` / `.private_key_path` / `.installations` | 2.2 節の値。鍵は絶対パス | PAT を廃止した (#19)。`installations` は `repositories` の owner と過不足なく対応させる |
| `max_usd_per_task` | 6 | 所有者の決定 (#52)。host の上限で、リポジトリの `limits.max_usd`・`limits.max_usd_by_size` はこれ以下でなければ設定エラー。`follow_up.max_usd_per_pull_request` の既定もこの値 |
| `budgets.daily_usd` / `.monthly_usd` | 例: 20 / 300 | 期間の上限 (UTC)。dispatch で強制される |
| `budgets.automation` | 例: `{"daily_usd": 5}` | これが無いと automation は1つも起動しない (`dry-run` に `automation_budget_not_configured`) |
| `knowledge_proposals` | `false` (既定と同じ。書かなくてもよい) | 知見の提案は 8 節の確認のときだけ `true` にする |
| `follow_up` | 書かない | 既定で有効 (review・CI とも、PR ごとに3回、`max_usd_per_task` 分、連続失敗2回) |

Webhook の通知は任意。使うなら URL を1行で owner-only のファイルに置き、そのパスを書く (URL は config に書かない。`https` だけ):

```bash
(umask 077; pbpaste > "$HOME/.aidd-autopilot/webhook-url")
chmod 600 "$HOME/.aidd-autopilot/webhook-url"
tmp="$(mktemp "$(dirname "$CONFIG")/.config.XXXXXX")"
jq --arg file "$HOME/.aidd-autopilot/webhook-url" '.notifications = {webhook_url_file: $file}' "$CONFIG" > "$tmp" \
  && chmod 600 "$tmp" && mv "$tmp" "$CONFIG"
```

最後に、GitHub の Settings → Developer settings → Personal access tokens で、旧版の controller 用・runner 用の PAT を削除する。

### 2.5 image を作り直して digest を固定する

request の契約が増えた (`limits.max_usd_by_size`、follow-up の `kind: "ci"`、`knowledge` など) ので、controller の更新と同時に
runner image を作り直す (README「リポジトリ設定」の注意)。`AP_CONTROLLER_CONFIG` を付けると、`scripts/build-image.sh` が
config の `runner_image`・`proxy_image` を新しい digest に書き換える (mode 0600 のまま)。

```bash
AP_CONTROLLER_CONFIG="$HOME/.aidd-autopilot/config.json" scripts/build-image.sh
bin/aidd-autopilot controller verify-images
```

`verify-images` は image ごとの判定を JSON で出し、不一致・不在なら非0で終わる。出力の末尾の `runner_image=`・`proxy_image=` を
控える (10 節のロールバック先になる)。

### 2.6 base branch の ruleset で承認を必須にする

知見の PR は「次の run から読まれる指示」を変える。release gate は「PR 必須」の rule があることだけを確かめ、承認数は見ない。
そのため base branch の ruleset で必須の承認数を 1 以上にする (README「知見の提案」)。

1. sandbox の Settings → Rules → Rulesets → `require-pr` を開く
2. "Require a pull request before merging" の "Required approvals" を 1 にする。対象 (`main`・`develop`) と bypass actor が空であることは変えない
3. 確かめる:

   ```bash
   gh api repos/chun-mura/aidd-autopilot-sandbox/rulesets/28322263 \
     --jq '{bypass_actors, approvals: (.rules[] | select(.type == "pull_request") | .parameters.required_approving_review_count)}'
   ```

   `bypass_actors` が `[]`、`approvals` が 1 以上であること。autopilot の PR は App の bot が作るので、所有者が承認できる

autopilot に任せる他のリポジトリがあれば、その解決済み base branch にも同じ ruleset を置く。

### 2.7 doctor と dry-run

```bash
bin/aidd-autopilot doctor
```

`NG` が1つでもあれば終了コード 1。`fix:` の指示に従って直し、`NG` が無くなるまで繰り返す。この時点では watcher を
止めているので `service` は `WARN` でよい (2.8 節で直る)。特に次が `OK` であること:

| 項目 | 確かめること |
|---|---|
| `config` | 新しい形の config を読める (旧 PAT キーが残っていない) |
| `github_app_key` | 秘密鍵が自分の所有する mode 0600 か 0400 の RSA の PEM |
| `image_pins` | 2.5 節の digest の image がローカルにある |
| `pull_request_required:chun-mura/aidd-autopilot-sandbox@develop` | `develop` に PR 必須の rule があり、bypass actor を読めた (Administration write の token で `bypass_actors` が返った) |
| `github_app_token:chun-mura` | installation token を実際に発行できた (確認後すぐ失効させる)。HTTP 422 なら installation で権限を承認していない |

続けて shadow 実行で dispatch のゲートを通す (ラベル・push・PR は変えない):

```bash
bin/aidd-autopilot controller dry-run
```

### 2.8 watcher を入れ直す

macOS:

```bash
scripts/install-launchd.sh
bin/aidd-autopilot doctor
```

`scripts/install-launchd.sh` は controller を bundle し直し、plist を書いて読み込み直す (既にあれば unload してから load する)。
`doctor` の `service` が `OK` (plist に `AbandonProcessGroup` がある今の版) になることを確かめる。
Linux は 7 節 (`scripts/install-systemd.sh`)。

## 3. #19 GitHub App: 実 GitHub での確認

**記録先**: `docs/verification/2026-11-30-github-app.md` の末尾に「実 GitHub での確認 (<日付>)」の節を足し、「未確認」の該当行を消す。

### 3.1 token の発行と PAT なしの PR 作成

1. 2.7 節の `doctor` の `github_app_token:chun-mura` と `pull_request_required:...@develop` の `OK` を記録する
2. sandbox に小さい Issue を作る。この PR を 4 節でも使うので、後で CI を落とせる変更 (`src/cart.js` に関数を1つ足し、
   `test/` に試験を足す、など) にする:

   ```bash
   gh issue create -R chun-mura/aidd-autopilot-sandbox \
     --title "<小さい変更のタイトル>" --body "<受け入れ条件>" \
     --label aidd:run --label aidd:size-S
   ```

3. watcher の tick (60 秒ごと) を待ち、`controller status` で run が `succeeded` になるまで見る。表に stage と経過時間が出る
4. PR の作者が App の bot (`<App の slug>[bot]`) であることを確かめる:

   ```bash
   gh pr list -R chun-mura/aidd-autopilot-sandbox --state open --json number,author,headRefName,url
   ```

5. runner token の失効が失敗していないことを確かめる。失敗すると worker のログに token を含まない警告が出る:

   ```bash
   grep -c 'could not be revoked' "<data_directory>/production/logs/<run-id>.log"
   ```

   0 であること。

### 3.2 runner token の範囲と失効

publish stage が受け取るのと同じ token (`GitHubApp.mintRunnerCredential`: 対象リポジトリ1つ、`contents: write` だけ) を手元で発行し、
何ができて何ができないかを確かめる。下の script は token を表示せず、HTTP の status とリポジトリ名だけを出し、最後に token を失効させる。
**この script は書いた時点で bundle と鍵の読み込みまでしか動かしていない。GitHub の応答 (下の「期待」) は未確認。**

sandbox に一時 branch (`aidd-scope-check-<時刻>`) を作り、最後に消す。5 が 2xx になった場合は `develop` に commit が入っているので、
その commit を PR で戻し、ruleset を見直す。

```bash
work="$(mktemp -d)"
cat > "$work/scope-check.ts" <<'EOF'
// Mints a runner credential the way the publish stage gets one, checks what it can reach, and revokes it.
// The token stays in this process: only HTTP statuses and repository names are printed.
import { createPrivateKey } from "node:crypto";
import { readFile } from "node:fs/promises";
import { GitHubApp } from "./packages/adapter-github/src/github-app.ts";

const env = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set`);
  return value;
};
const repository = env("SCOPE_REPO");
const baseBranch = env("SCOPE_BASE_BRANCH");
const [owner] = repository.split("/");
const app = new GitHubApp({
  appId: Number(env("SCOPE_APP_ID")),
  privateKey: async () => createPrivateKey(await readFile(env("SCOPE_KEY_PATH"))),
  installations: { [owner!]: Number(env("SCOPE_INSTALLATION_ID")) },
  repositories: [repository],
});
const credential = await app.mintRunnerCredential(repository);
console.log(`minted: expires_at=${credential.expires_at}`);
const api = (method: string, path: string, body?: unknown) => fetch(`https://api.github.com${path}`, {
  method,
  headers: {
    accept: "application/vnd.github+json",
    authorization: `token ${credential.token}`,
    "x-github-api-version": "2022-11-28",
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const content = Buffer.from("aidd-autopilot runner token scope check\n").toString("base64");
const branch = `aidd-scope-check-${Date.now()}`;
try {
  const listed = await api("GET", "/installation/repositories");
  const names = ((await listed.json()) as { repositories?: { full_name: string }[] }).repositories?.map((r) => r.full_name) ?? [];
  console.log(`1 installation/repositories: HTTP ${listed.status} ${JSON.stringify(names)}`);
  const base = await api("GET", `/repos/${repository}/git/ref/heads/${baseBranch}`);
  const baseSha = ((await base.json()) as { object?: { sha?: string } }).object?.sha;
  const created = await api("POST", `/repos/${repository}/git/refs`, { ref: `refs/heads/${branch}`, sha: baseSha });
  console.log(`2 create scratch branch ${branch}: HTTP ${created.status}`);
  const plain = await api("PUT", `/repos/${repository}/contents/aidd-scope-check.txt`, { message: "scope check", content, branch });
  console.log(`3 write a file on the scratch branch: HTTP ${plain.status}`);
  const workflow = await api("PUT", `/repos/${repository}/contents/.github/workflows/aidd-scope-check.yml`, { message: "scope check", content, branch });
  console.log(`4 write .github/workflows/ on the scratch branch: HTTP ${workflow.status}`);
  const direct = await api("PUT", `/repos/${repository}/contents/aidd-scope-check.txt`, { message: "scope check", content, branch: baseBranch });
  console.log(`5 write a file directly on ${baseBranch}: HTTP ${direct.status}`);
  const removed = await api("DELETE", `/repos/${repository}/git/refs/heads/${branch}`);
  console.log(`6 delete scratch branch: HTTP ${removed.status}`);
} finally {
  await app.revokeInstallationToken(credential.token).then(
    () => console.log("7 revoke: HTTP 204"),
    (error: unknown) => console.log(`7 revoke: ${error instanceof Error ? error.message : "failed"}`),
  );
  const after = await api("GET", "/installation/repositories");
  console.log(`8 use after revoke: HTTP ${after.status}`);
}
EOF
# esbuild resolves the import from the current directory: run this from the controller checkout.
node_modules/.bin/esbuild --bundle --platform=node --format=esm --loader=ts --outfile="$work/scope-check.mjs" < "$work/scope-check.ts"
CONFIG="$HOME/.aidd-autopilot/config.json"
SCOPE_REPO=chun-mura/aidd-autopilot-sandbox SCOPE_BASE_BRANCH=develop \
SCOPE_APP_ID="$(jq -r '.github_app.app_id' "$CONFIG")" \
SCOPE_KEY_PATH="$(jq -r '.github_app.private_key_path' "$CONFIG")" \
SCOPE_INSTALLATION_ID="$(jq -r '.github_app.installations["chun-mura"]' "$CONFIG")" \
node "$work/scope-check.mjs"
rm -rf "$work"
```

| # | 確かめること | 期待 (未確認) |
|---|---|---|
| minted | 発行できる。権限が `contents: write` (と暗黙の metadata) だけでなければ `mintRunnerCredential` 自身が例外にする | `expires_at` が約1時間後 |
| 1 | token が見えるリポジトリ | HTTP 200、`["chun-mura/aidd-autopilot-sandbox"]` だけ (App を他のリポジトリにも install していても出ない) |
| 2・3 | 作業 branch への書き込み (陽性対照) | 2xx |
| 4 | `.github/workflows/` の変更 (Workflows 権限なし) | 2xx でない |
| 5 | base branch への直接の書き込み (ruleset `require-pr`) | 2xx でない |
| 6 | 一時 branch の削除 | 204 |
| 7・8 | 失効と、失効後の利用 | 7 は 204、8 は 401 |

### 3.3 完了条件との対応

| #19 の完了条件 | 根拠 |
|---|---|
| PAT を使わずに、tick から PR 作成まで通る | 3.1 節 (旧 PAT は 2.4 節で削除済み) |
| runner に渡る token が、その run のリポジトリだけに効き、期限が run の長さに見合っている | 3.2 節の 1〜5・7・8。期限は publish の直前に発行し、publish stage の上限 + 60 秒に足りなければ publish しない (実 Docker の記録済み) |
| controller の資格情報がどの container にも渡らない | 既存の試験 (`docs/verification/2026-11-30-github-app.md`「資格情報の試験で確かめたこと」) |
| `npm run test:docker` と実 GitHub での確認を verification 文書に記録する | test:docker は記録済み。実 GitHub はこの節の結果を追記する |

org / enterprise から継承した ruleset の `bypass_actors` の可視性は、個人アカウントの sandbox では確かめられない。未確認のまま残し、
記録にそう書く。

## 4. #22 レビューへの follow-up と #23 の残り (sandbox の1回のセッション)

**記録先**: `docs/verification/2026-11-30-follow-up-runs.md` の末尾に「実 GitHub での確認 (<日付>)」の節を足し、「未確認」の該当行を消す。
#23 は閉じているが、残りの2点もここに記録する。

### 4.1 「変更を求める」レビューからの follow-up (#22)

対象は 3.1 節の PR (新しい版の controller が作り、台帳 `<data_directory>/production/pull-requests/chun-mura__aidd-autopilot-sandbox__<PR 番号>.json` がある PR)。
所有者は sandbox の OWNER なので、信頼できる作者に当たる。

1. 今の先頭を控える:

   ```bash
   gh pr view <PR 番号> -R chun-mura/aidd-autopilot-sandbox --json headRefOid --jq .headRefOid
   ```

2. GitHub の画面で PR の "Files changed" を開き、inline コメントを1つ以上付けてから "Request changes" で review を出す。
   inline コメントが不要なら CLI でもよい:

   ```bash
   gh pr review <PR 番号> -R chun-mura/aidd-autopilot-sandbox --request-changes --body "<直してほしいこと>"
   ```

3. tick は台帳のある PR を PR ごとに5分 (`follow_up.poll_interval_seconds`) おきに読む。最大5分と tick の間隔を待ち、
   PR に `aidd:running` が付き、`controller status` に follow-up が出ることを確かめる
4. run が終わったら、RunRecord を確かめる:

   ```bash
   bin/aidd-autopilot controller status --json \
     | jq '[.[] | select(.kind == "follow_up") | {run_id, state, pr: .follow_up.pull_request.number, head_sha: .follow_up.head_sha, review_ids: .follow_up.trigger.review_ids}]'
   ```

5. 同じ PR に commit が積まれ、push が fast-forward だったことを確かめる (1 の先頭が新しい先頭の祖先):

   ```bash
   gh api repos/chun-mura/aidd-autopilot-sandbox/compare/<1 の先頭>...<新しい先頭> --jq .status
   ```

   `ahead` であること。
6. 指摘ごとの返信 (fixed は直した commit の sha、deferred・rejected は根拠) が、inline コメントにはそのスレッドへ、
   review 本文には PR へのコメント1件で付いていることを PR の画面で確かめる。`aidd:running` が外れていること
7. 全部 deferred か rejected だった場合は push されず返信だけになる (`no_changes`)。そのときは 5 を飛ばし、そう記録する

信頼できない作者のレビューで起動しないこと、上限で止まってコメントすること、緊急停止中に dispatch・publish しないことは、
単体試験・e2e・実 Docker の試験 (`tests/docker/follow-up.test.ts`) で確かめてある。実 GitHub で上限まで回すのは予算を使うので、
必須にしない。

#22 の完了条件のうち実機が要るのは「信頼できる作者のレビューコメントで follow-up run が起動し、同じ PR に修正 commit が積まれる」で、
1〜6 がその根拠になる。

### 4.2 CI の失敗からの follow-up と #23 の未確認2点

**前提**: sandbox の `develop` に GitHub Actions の workflow が無い。所有者が PR で足す (autopilot は `.github/workflows/` を変えられない)。
action は autopilot の `.github/workflows/ci.yml` と同じ commit で固定する:

```yaml
# .github/workflows/test.yml (develop へ PR で足す)
name: test
on:
  pull_request:
  push:
    branches: [develop]
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: 22
      - run: npm test
```

この workflow を develop に入れた後の先頭で、PR の CI が動く。手順:

1. 4.1 節の後の PR の branch に、所有者が失敗する試験を1つ足して push する (作業 branch は ruleset の対象外)。
   push の後、PR の先頭はその commit になる
2. Actions の run が `failure` で終わり、最新の run の作成から 120 秒たった後の polling で、CI の follow-up が起動することを待つ
3. **#23 の未確認 1 (`pull_request` の run の `head_branch`・`head_repository`)**: controller は `head_branch` が PR の branch で、
   `head_repository.full_name` が PR のリポジトリの run だけを使う。実際の値を記録する:

   ```bash
   gh api "repos/chun-mura/aidd-autopilot-sandbox/actions/runs?head_sha=<1 の commit>&per_page=100" \
     --jq '.workflow_runs[] | {name, event, head_branch, head_repository: .head_repository.full_name, status, conclusion}'
   ```

   `event: "pull_request"` の run で `head_branch` が PR の branch 名、`head_repository` が `chun-mura/aidd-autopilot-sandbox` なら確認できた。
   2 で follow-up が起動したことも、この絞り込みを通った根拠になる
4. **#23 の未確認 2 (job ログの末尾の取得と Range)**: ログの保存先は末尾指定の Range を無視するため、adapter は開始位置で取り直す。
   実際に末尾が取れたかを、follow-up の request の `ci` の指摘で確かめる (ログの本文は記録に写さない):

   ```bash
   bin/aidd-autopilot controller status --json \
     | jq '[.[] | select(.kind == "follow_up" and .follow_up.trigger.ci != null) | {run_id, state, ci: [(.request.follow_up.findings // [])[] | select(.kind == "ci") | {id, log_read: (.body | contains("Log: could not be read") | not), length: (.body | length)}]}]'
   ```

   `log_read` が `true` なら末尾を取れている。`false` なら worker のログ (`<data_directory>/production/logs/<run-id>.log`) と、
   README「Egress 制限」のホストの通信先 (job log の redirect 先) を確かめる。1 MiB を超えるログでの取り直しの経路は、
   試験の失敗出力を大きくしないと通らない (未確認のまま残してよい)
5. follow-up の commit で CI が通り、PR に返信が付くことを確かめる。4.1 節の 5 と同じ方法で fast-forward を確かめる
6. 最後に、1 で足した失敗する試験が PR に残っていないことを確かめる (follow-up が直したか、所有者が消す)

PR ごとの上限は3回 (`max_runs_per_pull_request`)。4.1 節と 4.2 節で2回使う。確認が終わった PR は、通常のレビューとして
所有者が merge か close を決める。

## 5. #3 triage の設計要否 (needs_design) の sandbox での確認

**記録先**: 新しい文書 `docs/verification/<日付>-triage-needs-design.md` (設計書 `docs/superpowers/specs/2026-11-29-triage-needs-design-design.md`
7 節「確認」「集計」が `docs/verification/` への記録を求めている)。

1. ラベル S を付けずに2件の Issue を作る (どちらも `aidd:run` だけ):
   - 公開 API を変える Issue (以前の sandbox の #12 相当。例: `Cart.addItem` の引数を変える)。期待: `row: needs_design` で設計に進む
   - README の1行の変更。期待: `row: direct` で設計に進まない
2. 終わったら、run ごとの判定を記録する:

   ```bash
   bin/aidd-autopilot controller status --json \
     | jq '[.[] | select(.request.task.repository == "chun-mura/aidd-autopilot-sandbox" and .result.artifacts.design_decision != null) | {issue: .request.task.issue_number, run_id, state, decision: (.result.artifacts.design_decision | fromjson)}]'
   ```

3. 検証期間の集計 (設計書 7 節と同じ式):

   ```bash
   bin/aidd-autopilot controller status --json \
     | jq '[.[] | .result.artifacts.design_decision // empty | fromjson] | group_by(.row) | map({row: .[0].row, count: length, needs_design: (map(select(.needs_design)) | length)})'
   ```

- needs_info で止まった run には `design_decision` が無い
- 設計に進む run は費用が増える (以前の検証で size M の run が 2.39 USD)。sandbox は `limits.max_usd: 3`。検証の run のうち2件以上が
  `budget_exceeded` で blocked になったら、設計書 7 節「費用」のとおり予算を見直す
- `prune` は終わった run の記録を消すので、集計は prune の前に取る
- `row: label_s` で `needs_design` が true の run が検証期間中に2件以上あれば、ラベル S を優先する判断を見直す (設計書 7 節)

#3 の本文は verify・review のプロンプトの基準にも触れている。triage の判定のほかに何を確かめたら閉じるかは、所有者が決める
(この文書では triage の部分だけを扱う)。

## 6. #30 知見の提案: マージした知見を次の run が読むこと

**記録先**: `docs/verification/2026-11-30-knowledge-proposals.md` の末尾に「実 GitHub での確認 (<日付>)」の節を足し、「未確認」の該当行を消す。

### 6.1 有効にする

1. host の config で `knowledge_proposals` を `true` にする:

   ```bash
   CONFIG="$HOME/.aidd-autopilot/config.json"
   tmp="$(mktemp "$(dirname "$CONFIG")/.config.XXXXXX")"
   jq '.knowledge_proposals = true' "$CONFIG" > "$tmp" && chmod 600 "$tmp" && mv "$tmp" "$CONFIG"
   ```

2. sandbox の default branch (`main`) の `.aidd/autopilot.json` に `knowledge` を足す PR を作り、merge する。既存のキーは残す:

   ```json
   {
     "schema_version": 1,
     "base_branch": "develop",
     "limits": { "max_usd": 3 },
     "knowledge": { "enabled": true }
   }
   ```

   `knowledge.paths` の既定は `["CLAUDE.md", "AGENTS.md"]`。`develop` に `CLAUDE.md` は無いが、無いファイルには新しく書く。
   知見の phase の予算は既定 0.5 USD (run の予算の内側)
3. `bin/aidd-autopilot doctor` で `repository_config` が `OK` のままであることを確かめる

### 6.2 知見の PR を受け取り、merge する

1. 成功する run を回す (5 節の run でもよい)。提案は成功した Issue の run だけで動き、提案0件のこともある。run の結果を確かめる:

   ```bash
   bin/aidd-autopilot controller status --json \
     | jq '[.[] | select(.state == "succeeded" and .kind == null) | {issue: .request.task.issue_number, run_id, knowledge_pull_request, knowledge_skipped: .result.artifacts.knowledge_skipped}]'
   ```

   `knowledge_pull_request.url` があれば PR ができている。`knowledge_skipped` に理由があれば、その run では提案されていない
2. 知見の PR (`知見: #<番号>`、ラベル `aidd:knowledge`) の冒頭の注意書き・元の Issue と作業の PR へのリンク・変更したファイルと行数を確かめる。
   本文と差分を読み、内容が妥当なら承認して merge する (2.6 節で承認が必須になっている)。妥当でなければ close して、理由を記録する
3. merge commit を控える:

   ```bash
   gh pr view <知見の PR 番号> -R chun-mura/aidd-autopilot-sandbox --json mergeCommit --jq .mergeCommit.oid
   ```

### 6.3 次の run が読むこと

1. merge の後に、知見が効く Issue (知見が述べる落とし穴やコマンドに関わる変更) を作って run を回す
2. その run の base に知見の merge commit が入っていることを確かめる:

   ```bash
   bin/aidd-autopilot controller status --json \
     | jq -r '.[] | select(.request.task.issue_number == <Issue 番号> and .kind == null) | .base_sha'
   gh api repos/chun-mura/aidd-autopilot-sandbox/compare/<merge commit>...<base_sha> --jq .status
   ```

   `ahead` か `identical` であること
3. 作業の PR (差分・本文・検証の結果) に知見が反映されているかを読み、判断と根拠を記録する。agent stage の Claude Code は workspace を
   cwd にして project の `CLAUDE.md` を読む (`buildClaudeArguments` の試験で固定) が、モデルが実際に従ったかは出力からしか分からない。
   反映が読み取れない知見だった場合は、別の知見で繰り返す
4. 確認が終わったら、6.1 節の 1 を `false` に戻すかどうかを決める (戻さなければ、以後の成功した run で提案が続く)

#30 の完了条件「次の run で、マージされた知識が参照される」の根拠が 6.3 節になる。他の2条件 (変更案が PR で届く、
人のレビューなしにマージされる経路がない) は、6.2 節と 2.6 節の ruleset で確かめる。

## 7. #20 Linux ホストでの常駐と test:docker

**記録先**: 新しい文書 `docs/verification/<日付>-linux-host.md`。実行環境の表 (OS・アーキテクチャ・Docker・Node.js・image の digest・試験したコード) は
既存の verification 文書と同じ形にする。

Linux のホスト (systemd の user session が使えるもの) で:

1. 前提ツール (README「前提」): Docker、Node.js 22 以上、git、`jq`、`python3`、任意で `gh`。`scripts/build-image.sh` は `shasum` を使う
   (Linux では perl の `shasum` が要る。入っていなければ足す。Linux でこの script を通したことは未確認)
2. clone して controller をビルドし、config を作る (README「セットアップ」の 1〜2。macOS の config の控えを流用しない。秘密鍵は Linux 側に置き直す):

   ```bash
   npm ci
   npm --prefix apps/controller run build
   bin/aidd-autopilot init
   ```

   macOS と同じ App・同じ sandbox を使う場合、2台の controller が同じリポジトリを同時に監視しないように、macOS の watcher を止める
   (`launchctl unload "$HOME/Library/LaunchAgents/com.aidd-autopilot.watcher.plist"`)。2台の同時運用は試験していない (未確認)
3. image を作り、digest を config に書き、確かめる:

   ```bash
   AP_CONTROLLER_CONFIG="$HOME/.aidd-autopilot/config.json" scripts/build-image.sh
   bin/aidd-autopilot controller verify-images
   ```

   base image (`node:22-bookworm@sha256:a25c99...`) の digest がそのアーキテクチャで解決できるかを記録する (amd64 では未確認)
4. `bin/aidd-autopilot doctor` を `NG` なしにする
5. 常駐させる:

   ```bash
   scripts/install-systemd.sh
   sudo loginctl enable-linger "$(id -un)"   # ログアウト中も動かす場合
   systemctl --user list-timers aidd-autopilot-watcher.timer
   journalctl --user -u aidd-autopilot-watcher.service
   bin/aidd-autopilot doctor
   ```

   `doctor` の `service` が `OK` (service に `KillMode=process` がある今の版) であること
6. tick・status・stop・resume を Linux で動かす。sandbox に S の Issue を1件作り、run が agent stage にいる間に:
   - `systemctl --user status aidd-autopilot-watcher.service` で tick の service が終わっていても、`controller status` で run が進み続けること
     (worker が tick の終了後も残る。`KillMode=process`。実機では未確認の項目)
   - 別の Issue で、実行中に `bin/aidd-autopilot controller stop --reason "linux drill"` を実行し、run が blocked になり、
     `docker ps -aq --filter label=dev.aidd-autopilot.run-id` が空になること。その後 `bin/aidd-autopilot controller resume`
7. 実 Docker の境界試験 (3 の image の上で。Docker の address pool に空きを残す。README「実 Docker の境界試験」):

   ```bash
   npm run test:docker
   docker ps -aq --filter label=dev.aidd-autopilot.run-id
   ```

   要約行 (`Test Files ...`・`Tests ...`) と所要時間、残った container の数 (0 であること) を記録する。失敗した試験は、
   既存の記録 (`limits.test.ts` の OOM の timeout など) と同じ種類かを分けて書く

| #20 の完了条件 | 根拠 |
|---|---|
| Linux 上で tick・status・stop・resume が動く | 5・6 |
| Linux で controller の単体試験と e2e が CI で通る | CI の `checks-linux` (ubuntu-latest で `npm run typecheck` と `npm test`)。main の CI の結果を記録する |
| Linux で `npm run test:docker` を実行し、verification 文書に記録する | 7 |
| macOS の既存の経路が壊れていない | 2.8 節の `doctor` と 3 節の run |

確認の後、Linux と macOS のどちらで常駐させるかを決め、使わない側の watcher を止める。

## 8. 決めること

### 8.1 review_risk を shadow から label に切り替える時機

リスク判定は既定で `shadow` (PR 本文に「## リスク判定」節を書くだけ)。`label` にすると `aidd:risk-low` / `aidd:risk-high` も付く。
切り替えはリポジトリの default branch の `.aidd/autopilot.json` の `review_risk.mode` で行う (承認・自動マージは今後も行わない)。

判断の材料 (3〜6 節の run で集まる):

- PR 本文の「## リスク判定」の判定が、所有者の見立てと合っているか
- 判定の失敗の頻度。失敗は高リスク扱いになり、`review_risk_error` に区分が残る:

  ```bash
  bin/aidd-autopilot controller status --json \
    | jq '[.[] | select(.result.artifacts.review_risk_error != null) | {issue: .request.task.issue_number, run_id, error: .result.artifacts.review_risk_error}]'
  ```

- 高リスクのパスを `review_risk.high_risk_paths` に書くか (ingest がすべての commit に当てる。`.aidd/autopilot.json` は常に高リスク)

切り替えの例 (sandbox の `main` の `.aidd/autopilot.json` に足す): `"review_risk": { "mode": "label" }`。
follow-up run はリスク判定をやり直さない (PR には Issue の run の判定が残る) ことも踏まえて決める。

### 8.2 `checks-linux` を required check にするか

autopilot のリポジトリの main の ruleset「main: PR and CI required」は、今は job `checks` (macOS) の成功だけを求める。
`checks-linux` (ubuntu-latest) を足すと、Linux の flock の経路が壊れた PR も merge できなくなる。Linux で常駐させる (7 節) なら足す理由が強い。

今の設定を確かめる:

```bash
gh api repos/chun-mura/aidd-autopilot/rulesets --jq '.[] | {id, name}'
gh api repos/chun-mura/aidd-autopilot/rulesets/<id> --jq '.rules[] | select(.type == "required_status_checks") | .parameters.required_status_checks'
```

変えるときは Settings → Rules → Rulesets で `checks-linux` を required status check に足し、README「CI」の節も直す。

## 9. ロールバックと緊急停止

### 9.1 image のロールバック (config の変更)

CLAUDE.md「Runtime invariants」のとおり、image のロールバックはコードを戻さず、config の digest を以前の版に戻して
`verify-images` を通す:

```bash
CONFIG="$HOME/.aidd-autopilot/config.json"
tmp="$(mktemp "$(dirname "$CONFIG")/.config.XXXXXX")"
jq --arg runner "<以前の runner digest>" --arg proxy "<以前の proxy digest>" '.runner_image = $runner | .proxy_image = $proxy' "$CONFIG" > "$tmp" \
  && chmod 600 "$tmp" && mv "$tmp" "$CONFIG"
bin/aidd-autopilot controller verify-images
```

- 戻せるのは、今の controller と同じ request の契約で作った image (2.5 節以降に作ったもの) だけ。2.1 節で控えた旧版の digest は、
  `max_usd_by_size`・follow-up・`knowledge` を知らない runner なので、新しい controller の request を拒否しうる。README は
  「request の契約が増えたので runner image を作り直す」と書いており、旧 digest へ戻すときは controller も戻す
- controller を #57〜#83 より前に戻すのは、CLAUDE.md のとおりレビュー済みのデプロイ変更として行う (該当の merge の revert、2.1 節で控えた config、
  その時点の image)。旧版の config は PAT が要り、PAT は 2.4 節で削除しているので、戻すには PAT を発行し直す。
  `split_proposed` を知らない版へ戻すときは、先に README「image の検証」の手順でその記録を退避する。この戻し方の通しの手順は試していない (未確認)

### 9.2 機能だけを止める (ロールバックなし)

| 止めたいもの | 変更 |
|---|---|
| review の follow-up | config `follow_up.review: false` (リポジトリごとなら `.aidd/autopilot.json` の `follow_up.review: false`) |
| CI の follow-up | config `follow_up.ci: false` (リポジトリごとなら `.aidd/autopilot.json` の `follow_up.ci: false`) |
| 知見の提案 | config `knowledge_proposals: false` |
| リスクのラベル | `.aidd/autopilot.json` の `review_risk.mode: "shadow"` |
| automation | `.aidd/autopilot.json` から `automations` を消す (次の tick で状態も消える) |

止まった follow-up を再開するコマンドは無い。台帳 (`<data_directory>/production/pull-requests/<owner>__<repo>__<番号>.json`) を消すと、
回数・予算・処理済みの review も消える (README「PR のレビューへの追従」)。

### 9.3 緊急停止と解除

```bash
bin/aidd-autopilot controller stop --reason "<理由>"
```

- 新規 dispatch を止め、進行中の run (並列の全部) と automation の起動を止める。tick lock を待たない。watcher (launchd・systemd) は止めない
- 出力の `runs[].branch` と `pull_request_url` を確かめる。停止の前に push 済みの branch が remote に残っていれば消し、PR があれば閉じる。
  知見の branch を push 済みの run は `runs[].knowledge_branch` に出る
- `pending_runs` が空でなければ終了コード 1。もう一度同じ理由で実行してよい

解除:

```bash
bin/aidd-autopilot controller resume
```

未完了の run・automation の起動・label の付いた Docker の資源が残っている間は拒否される。残りは `controller status` と
`docker ps -aq --filter label=dev.aidd-autopilot.run-id` で確かめる。

鍵が漏れた疑いがあるときは、App の設定画面で鍵を削除して作り直し、`github_app.private_key_path` のファイルを置き換える
(発行済みの installation token は最長1時間で切れる)。進行中の run を遮断するには、先に `controller stop` を使う。

## 10. #34 を閉じる

次がそろったら、親 Issue #34 の残り (本文の「状況」の節) を消して閉じる。

| Issue | 閉じる条件 | 節 |
|---|---|---|
| #19 | 3 節の結果を `2026-11-30-github-app.md` に追記した | 3 |
| #22 | 4.1 節の結果を `2026-11-30-follow-up-runs.md` に追記した (#23 の残り2点も 4.2 節で追記) | 4 |
| #3 | 5 節の記録を作り、verify・review の部分の扱いを決めた | 5 |
| #30 | 6.3 節の結果を `2026-11-30-knowledge-proposals.md` に追記した | 6 |
| #20 | 7 節の記録を作った | 7 |

記録の追記は docs だけの PR にする。PR の前に `scripts/check-home-paths.sh` を通す。

## 未確認

この文書を書いた時点で確かめられなかったこと:

- 3.2 節の script の GitHub の応答 (bundle・鍵の読み込みまでは確認した)。期待の HTTP status は GitHub の仕様からの見込み
- sandbox (GitHub Free の個人アカウント) で、org / enterprise から継承した ruleset の `bypass_actors` が見えるか
- 4.2 節の workflow を足した後、sandbox の Actions がどの event で何本の run を作るか (`pull_request` と、develop への `push`)。1 MiB を超えるログでの Range の取り直し
- 7 節: Linux での `scripts/build-image.sh` (`shasum`)、amd64 での base image の digest、systemd の `KillMode=process` で worker が残ること、
  Linux での `npm run test:docker`
- 9.1 節: controller を #57〜#83 より前に戻す通しの手順
- macOS と Linux の2台の controller で同じリポジトリを監視したときの振る舞い
