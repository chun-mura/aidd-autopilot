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
