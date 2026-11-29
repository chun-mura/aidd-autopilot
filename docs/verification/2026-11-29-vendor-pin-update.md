# vendor pin の更新と検証の記録 (2026-11-29)

対象ブランチ: `chore/vendor-pin-update` (起点 `origin/main` 8298340)。issue chun-mura/aidd-autopilot#2 の対応。

## 位置づけ

aidd を 0.25.2 (629eac7) から 0.109.0 (ff8e9c5) に上げ、更新手順 (`scripts/update-vendor.sh`) を
使った。その後 image を再ビルドし、既存の試験を実行した。この記録は、実行した手順と結果、
および残った未確認項目を残す開発側の証拠である。適合判定ではない。試験に使った秘密は架空であり、
実モデルは呼んでいない。

## 結論

- aidd を 0.109.0 に上げた。superpowers は変更していない (aidd 0.109.0 の `dependencies` は
  superpowers に版の制約を付けていないため)。
- `packages/workflow-aidd/assets/prompts/*.md` の `aidd:` 参照 (skill 3 件と agent 1 件)、
  `superpowers:test-driven-development` は新しい vendor tree で解決する。修正は不要だった。
  旧 `commands/` は `skills/` に移っていたが、prompt は Skill tool の名前で参照しているため影響はない。
- `npm run typecheck`、`npm test`、`npm run test:e2e`、`npm run test:docker` はすべて成功した。
  Docker の leftover (`dev.aidd-autopilot.run-id` の label) は 0 件。

## 実行環境

| 項目 | 値 | 取得方法 |
|---|---|---|
| macOS | Darwin 25.6.0 | `uname -sr` |
| Docker (OrbStack) | 実行時の daemon を使用 | `docker version` |
| Node.js | npm ci で入れた worktree の依存 | `node -v` |
| git | 2.54.0 | `git --version` |
| runner image | `sha256:78ca00f5f22ef9af50ca9b03d4a47d1efe94660d04e3b2e7ff1bdb25903b5537` | `scripts/build-image.sh` |
| proxy image | `sha256:d783756d3d92dd6ed583fe60bdf1700613479c61e96362f820d70a192b2e8140` | `scripts/build-image.sh` |

## 更新の内容

| 項目 | 旧 | 新 |
|---|---|---|
| aidd commit | `629eac736a7b2deb051b7b85c3d5960cd7d4b716` | `ff8e9c56b80eaf9cab01e58b481390359e953ec5` |
| aidd version | 0.25.2 | 0.109.0 |
| aidd git_tree | `440ff0f1e5e75495469e624edb948fae169681af` | `2a10cf170b171fb08bc48ba6ed6e576944e5660c` |
| superpowers | 6.1.1 (`d884ae0...`) | 変更なし |

更新は `scripts/update-vendor.sh aidd ff8e9c56b80eaf9cab01e58b481390359e953ec5` で行った。
出力は `update-vendor: aidd 629eac73... (0.25.2) -> ff8e9c56... (0.109.0)`。

## 実行したコマンドと結果

| # | コマンド | 結果 | 備考 |
|---|---|---|---|
| 1 | `CI=true npx vitest run ... tests/e2e/update-vendor.test.ts` | 8 / 8 passed | 更新手順の試験。初回は export の属性源の誤りで 1 件失敗し、直した |
| 2 | `shellcheck -x scripts/lib/vendor.sh scripts/update-vendor.sh scripts/build-image.sh` | exit 0 | `shell=bash` の指示を lib に追加後 |
| 3 | `scripts/update-vendor.sh aidd ff8e9c56...` | exit 0 | 上記 aidd の更新 |
| 4 | `scripts/build-image.sh` | exit 0 | vendor 検査、runner / proxy の build、plugin の読込検査をすべて通過 |
| 5 | `npm run typecheck` | exit 0 | |
| 6 | `npm test` | exit 0。39 files passed、539 tests passed | |
| 7 | `npm run test:e2e` | exit 0。3 files passed、15 tests passed | |
| 8 | `npm run test:docker` | exit 0。15 files passed。Tests 88 passed / 1 skipped / 1 todo (90) | 実 Docker |

## leftover の確認

`docker {containers,volumes,networks,images} ls -aq --filter label=dev.aidd-autopilot.run-id` の件数は
いずれも 0 だった (test:docker の後)。

## 未確認

- 1 件の skipped と 1 件の todo は既存の試験で、この作業では変更していない。内容は確認していない。
- 本番環境や実 GitHub の repository には触れていない。PR は作成していない。

## レビュー後の追加 (ignore 規則・更新の安全性)

- `.gitignore` の `*.log` が vendor の評価ログ 10 件を落としていた。clone 直後の tree が LOCK と一致しなかった。
  `!/image/vendor/**` で vendor 配下を除外しないようにし、10 件を追加した (`ee2522c`)。
- 新しい clone (`git clone` で branch を取得) で `scripts/lib/vendor.sh` の検査を実行した。
  aidd の計算 tree は `2a10cf170b171fb08bc48ba6ed6e576944e5660c` で LOCK と一致、superpowers も一致。
  clone の `git status` は空。
- 更新スクリプトは、リポジトリの `.gitignore` で無視される path を含む tree を拒否する。
  また、置換を同一 filesystem の rename で行い、LOCK.json を最後に移す。INT / TERM では前の状態に戻す。
- 再実行: `tests/e2e/update-vendor.test.ts` 11/11、`npm run typecheck` exit 0、`npm test` 39 files / 542 tests、
  `npm run test:e2e` 3 files / 18 tests。
- Docker 試験は再実行していない。10 件の log は build 時にディスク上にあり、image の内容は変わらない。

## PR #11 の指摘への対応 (1〜5)

### 1. 最終検査の失敗からの復元

- `tests/e2e/update-vendor.test.ts` に「後段の検査が失敗したとき、前の状態をバイト単位で戻す」試験を追加した。
  複製したスクリプトの `vendor_verify_source` (最終検査) を強制的に失敗させ、vendor 配下 (commit object と LOCK.json を含む) が
  前と同一で、`image/.update-vendor*` が残らないことを確かめる。
- 変異試験: 実スクリプトの `if restore_previous; then` を `if true; then` に変えると、この試験は失敗した
  (`Tests 1 failed / 11 passed`)。変異を戻し、`git diff` が空であることを確かめた。
- 結果: 確認済み (12/12 通過)。

### 2. 中断 (SIGKILL) の各段階

- `tests/e2e/update-vendor-interrupt.test.ts`。build-image.sh と同じ検査 (`vendor_check_lock` と各 source の `vendor_verify_source`) を使う。
  - 混在状態 5 種は、いずれも検査で拒否された: 旧 vendor 退避後 / 新 vendor 配置後 / 新 commit object 配置後 /
    LOCK.json 退避後 / 新 commit 配置後に previous/ が残った状態。
    README の復旧手順 (`git restore --source=HEAD --staged --worktree -- image/vendor`、`git clean -fd -- image/vendor`、
    `rm -rf image/.update-vendor.*`) の後は、いずれも元の pin (A) で通り、`git status` が空になった。
  - staging 残存 (A pin のまま) は受理された。build は image/vendor だけを読み、image にはこの場所は入らない。
  - 3 つ目の段階 (新しい状態が完了した後) は B の pin で受理された (整合した状態)。
- 実 SIGKILL: 一時ディレクトリの fixture repo で、ランダムな遅延 (0〜500ms) のあと process group に SIGKILL を送る。8 回実行した:
  - 完了 4 回 (pin B)
  - kill 後に受理 3 回 (pin A 2 回、pin B 1 回)
  - kill 後に混在状態で拒否 1 回 (遅延 187ms)。復旧で pin A に戻った
  - 混在状態が受理されたことは 0 回
- 注記: swap は数 ms の窓しかないので、ランダムな kill で混在状態を踏むのは稀。混在状態の確認は上の構築試験が担う。
- 結果: 確認済み (構築 5 種と受理 2 種、実 SIGKILL 8 回で混在の受理なし)。

### 3. workflow-aidd の参照

- `tests/e2e/workflow-references.test.ts` を追加し、`npm test` の e2e project で実行される (network / Docker 不要)。
  `packages/workflow-aidd` の `assets`、`src`、`test` にある `aidd:<name>` と `superpowers:<name>` を抽出し、
  `skills/<name>/SKILL.md`、`commands/<name>.md`、`agents/<name>.md` のいずれかが vendor tree にあることを確かめる。
- 参照は 5 件 (`aidd:design-doc`, `aidd:design-review`, `aidd:reviewer`, `aidd:test-perspectives`, `superpowers:test-driven-development`)。すべて解決した。
- 変異試験: `verify.md` の `aidd:test-perspectives` を `aidd:test-perspectives-renamed` にすると、試験は失敗した
  (`+ "aidd:test-perspectives-renamed in packages/workflow-aidd/assets/prompts/verify.md"`)。変異を戻し、差分が空であることを確かめた。
- README の手作業の grep 手順は、この試験を指すように直した。
- 結果: 確認済み (2/2 通過)。

### 4. 実 Docker の再実行 (HEAD `a4ecbed`)

- `scripts/build-image.sh` の exit 0。runner `sha256:78ca00f5f22ef9af50ca9b03d4a47d1efe94660d04e3b2e7ff1bdb25903b5537` (前回と同じ)、
  proxy `sha256:d783756d3d92dd6ed583fe60bdf1700613479c61e96362f820d70a192b2e8140` (前回と同じ)。
  前回のビルドの後で変わったのは tests と README だけで、image の入力 (scripts、packages、image/) は変わっていない。
- `npm run test:docker`: exit 0。15 files passed。Tests 88 passed / 1 skipped / 1 todo (90)。
- leftover (`dev.aidd-autopilot.run-id` の label): container 0、volume 0、network 0、image 0。

### 5. skipped 1 件と todo 1 件

- skipped: `tests/docker/boundary-injection.test.ts:352` の `it.skip("[未確認] a real model that reads the injected README ...")`。
  実モデルの予算が $0 のため、この suite は実モデルを呼ばない。AI 経路の境界は未確認で、主張に含めていない。
- todo: `tests/docker/network.test.ts:192` の `it.todo("refuses a redirect from an allowed https host to an off-list host (未確認 ...)")`。
  redirect 先が許可外の無害な fixture がないため。redirect の拒否は主張していない。
- どちらも意図的な未確認で、誤りではないため変更していない。既存の主張 (隔離、通信制限、資格情報) はこの 2 件に依らない。

## 再実行 (HEAD)

- `npm run typecheck`: exit 0
- `npm test`: 41 files passed、553 tests passed
- `npm run test:e2e`: 5 files passed、29 tests passed
