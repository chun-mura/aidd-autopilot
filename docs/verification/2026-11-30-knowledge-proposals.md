# 実 Docker 試験の記録: 知見の提案 (knowledge proposals) (2026-11-30)

## 位置づけ

この文書は、Issue #30「run で得た知見を CLAUDE.md などへの追記として別の PR で提案する」の実装 (PR #77) について、
**実行した手順・結果・試験で見えたこと・未確認の項目**を残す開発側の証拠材料である。適合の判定ではない。
`docs/verification/2026-11-30-harness-verify.md` と同じ形式で、同じ OrbStack 環境で実行した。

## 結論

- `npm run test:docker` を、この変更 (commit `7ab3cf0`) の上で実行し、exit 0。21 ファイルすべて成功。
  全体の要約は 106 件成功・1 件 skipped・1 件 todo (計 108 件)。既存の docker 試験の修正は不要だった。
  既知の不安定な試験 (`limits.test.ts` の OOM timeout、emergency-stop-cli の "returns as soon as…") も今回は1回で通った。
- 追加した `tests/docker/knowledge.test.ts` で、実コンテナについて次を確かめた。
  - ingest stage (network なし) が、知見の branch の追記だけの変更 (`CLAUDE.md` に1行) を `accept` した
  - 同じ ingest が、行の削除を `knowledge-not-append:CLAUDE.md`、`knowledge.paths` の外の `.md` を
    `knowledge-not-knowledge-file:src/notes.md`、`.md` でないファイルを `knowledge-not-knowledge-file:docs/agents/notes.txt` で退けた。
    どの場合も退けたのは知見の提案だけで、作業 branch の判定は変わらなかった
  - staged run (seed → deps → agent → ingest → publish) を stub claude で流し、知見の branch が base を親に持ち、
    `CLAUDE.md` の `## 検証` 見出しの下に追記されていること、作業 branch には知見の変更が入らないこと、
    publish stage が作業 branch の push の後に知見の branch をローカルの bare remote へ push したことを確かめた
- follow-up run (`origin.kind === "follow_up"`) の request は `knowledge` を持たない (単体試験
  `follow-up-controller.test.ts`)。docker 試験では follow-up と知見の組み合わせは流していない。
- 実モデルの提案の質、実 GitHub での知見の PR の表示とラベル、マージ後の次の run が追記を読むことは未確認 (末尾「未確認」)。

## 実行環境

| 項目 | 値 | 取得方法 |
|---|---|---|
| macOS | 26.7.3 | `sw_vers -productVersion` |
| OrbStack | 2.2.5 (2020500) | `orbctl version` |
| Docker server / client | 29.8.2 / 29.8.2 | `docker version` |
| Node.js (ホスト) | v22.23.5 | `node -v` |
| runner image | `sha256:1e3342c7892cfa95c4b01aadf59a5c9478cb5bdb31b4f0af20135d50dd0dc67a` | `scripts/build-image.sh` の出力 |
| proxy image | `sha256:2324eaabe01b8918a3794cbe4b91ed4285d4d7303751bbc08a4c9127821410bb` | `scripts/build-image.sh` の出力 |
| 試験したコード | `7ab3cf0` (branch `feat/knowledge-proposals`、origin/main `278f37d` = PR #75・#76 のマージ後を `295903a` で取り込み) | `git rev-parse HEAD` |

## 実行したコマンドと結果

| # | コマンド | 結果 | 備考 |
|---|---|---|---|
| 1 | `npm run typecheck` / `npm test` / `npm run test:e2e` | 通過 / 80 files 1524 passed / 10 files 71 passed | origin/main のマージ後 |
| 2 | `scripts/build-image.sh` | exit 0 | runner と proxy を作り直した (vendor の aidd は 714752f = 0.122.0) |
| 3 | `AIDD_DOCKER_TESTS=1 CI=true npx vitest run --workspace vitest.workspace.ts --project docker --no-file-parallelism tests/docker/knowledge.test.ts` | 5 件成功 | 単独実行 |
| 4 | `npm run test:docker` | exit 0、21 files、106 passed / 1 skipped / 1 todo | 全体、所要 283 秒 |

全体の実行で知見の試験が出力した値 (commit は試験ごとに作り直すので、単独実行とは異なる):

```text
knowledge-ingest accept: {"touched_paths":[],"proposal":{"verdict":"accept","reasons":[],"tip":"bcdb3777c7a52280401d82989956ef70279ed7d0","files":[{"path":"CLAUDE.md","added_lines":1}]}}
knowledge-ingest reject: knowledge-not-append:CLAUDE.md
knowledge-ingest reject: knowledge-not-knowledge-file:src/notes.md
knowledge-ingest reject: knowledge-not-knowledge-file:docs/agents/notes.txt
knowledge-run: work=dc036b160fecc55f0501eba6e1c441da7f016899 knowledge=10380f2ca2c7e4a7ad6aff13dfd9e14d83e34bb1 base=e2b9197bb18c0b0afa068c661d6bf1a93b677717
```

## 追加した docker 試験

- `tests/docker/knowledge.test.ts`
  - 「knowledge ingest inside its own container」: `produceRun` で作業 branch と知見の branch を持つリポジトリを作り、
    ingest コンテナに `--knowledge-*` の引数を渡して report を読む (受理1件、拒否3件)
  - 「knowledge proposal through a staged run」: `request.knowledge.enabled = true` の run を staged runner で流し、
    ローカルの bare remote に届いた2つの branch を `git` で調べる
- `tests/docker/fixtures/knowledge-claude/`: claude CLI の代役 (fake-claude の写し)。プロンプトに `<KNOWLEDGE_SETTINGS>` が
  あるときだけ知見の提案を返し、知見とリスクの phase では commit しない。モデルには接続しない

## 試験で見えたこと

- 知見の branch は git の plumbing (一時 index、`commit-tree`、`update-ref`) で作るため、agent stage の HEAD と作業ツリーは
  知見の phase の前後で変わらなかった (変われば workflow が `workspace_changed_by_knowledge` で止める)
- 知見の bundle は `refs/heads/<branch>-knowledge ^base` の thin bundle で、ingest は作業 branch を取り込んだ同じリポジトリで検査する

## 未確認

- 実モデルが `aidd:knowledge-proposal` で妥当な知見を提案するか (この試験の stub は固定の提案を返すだけ)
- 実 GitHub で知見の PR が `aidd:knowledge` ラベル付きで開き、本文 (引用した要約) と作業 PR の注記がどう表示されるか
  (単体試験で文字列は固定している)
- 知見の PR をマージした後、次の run が追記された `CLAUDE.md` を実際に読むこと (実機の記録が要る。このため PR は `Refs #30`)
- follow-up run と知見の組み合わせの実 Docker での振る舞い (単体試験のみ)
