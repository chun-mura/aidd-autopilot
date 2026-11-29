# 実 Docker 試験の記録: 依存の準備 (setup) の Python・Go 対応 (2026-11-30)

## 位置づけ

この文書は、リポジトリが `.aidd/autopilot.json` の `setup` で宣言した依存の準備を deps stage で実行し、
agent stage がその結果を使えることを実 Docker で確かめた記録である。開発側の証拠材料であり、
適合判定ではない。対象は Issue #17 (`chun-mura/aidd-autopilot#17`) と PR #60 (`feat/deps-setup`)。

## 結論

- `npm run test:docker` は exit 0。16 ファイル成功、90 件成功・1 件 skip・1 件 todo (計 92 件)。
  skip は実モデルを使う試験 (`boundary-injection.test.ts`)、todo は HTTP リダイレクトの試験 (`network.test.ts`)。どちらも前回から変わらない。
- 新規の `tests/docker/deps-setup.test.ts` は Python と Go の 2 件とも成功。agent stage が、deps stage が作った
  venv の `six` を import し、Go の module cache から `go vet` と `go test` を offline で実行した。
  結果は published branch の `probe.txt` で確かめた。`.venv` は branch の tree に入っていない。
- 試験の途中で 1 件失敗した。原因は試験用の probe が `go build ./...` を使い、リポジトリ直下にバイナリを残したこと
  (workflow は作業ツリーが clean でないと `workspace_not_ready` で止める)。試験の probe を `go vet ./...` と `go test ./...` に変えて解消した。
  workflow の動作は変えていない。
- 実行中に、workspace volume 上の `GOTMPDIR` で test バイナリが実行できないという懸念 (noexec) は出なかった。
  Go の test は `/workspace/cache/go-tmp` で実行され、通った。

## 実行環境

| 項目 | 値 | 取得方法 |
|---|---|---|
| Docker server | 29.8.2 | `docker info` |
| runner image | `sha256:f5838b2f302494147eba81687657d3974389cd7b4ef8745ea4a73e5fe8e36f4d` | `docker image inspect aidd-autopilot-runner:latest` (`scripts/build-image.sh` による再ビルド) |
| proxy image | `sha256:8fca5888024e904c8846ec66dbcef7a392a582f15c9d1ad2a66c3c12dd34e826` | `docker image inspect aidd-autopilot-proxy:latest` (前回と同じ) |
| 試験したコード | `ab144ad` (branch `feat/deps-setup`、起点 `origin/main` の `119f125` の上) | `git rev-parse HEAD` |
| Go (fixture の生成と単体の確認) | go1.26.4 darwin/arm64 (ホスト) | `go version` |
| runner image 内の Go | go1.27.4 (`image/Dockerfile` の `GO_VERSION`、sha256 は go.dev の release metadata) | `Dockerfile` |

## 実行したコマンドと結果

| # | コマンド | 結果 | 備考 |
|---|---|---|---|
| 1 | `scripts/build-image.sh` | exit 0 | runner `sha256:f5838b2f…`、proxy `sha256:8fca5888…`。このブランチの Dockerfile から作った |
| 2 | `npm run test:docker -- tests/docker/deps-setup.test.ts` (1 回目) | exit 1。Python ✓、Go ×。Tests 1 failed / 1 passed | Go の run は `failure_code: workspace_not_ready`。agent の 5 phase はすべて pass。原因は下の「初回の失敗」 |
| 3 | `npm run test:docker -- tests/docker/deps-setup.test.ts` (probe 修正後) | exit 0。1 file passed。Tests 2 passed (2) | Python 10.0 s、Go 48.4 s |
| 4 | `npm run test:docker` (全件、commit `ab144ad`) | **exit 0。16 files passed。Tests 90 passed / 1 skipped / 1 todo (92)** | 所要 216 s。前回の 88 passed に、新規の 2 件が加わった |

## 試験の内容 (`tests/docker/deps-setup.test.ts`)

2 件とも同じ手順で動かす。違うのは fixture、宣言した setup、deps stage の egress だけ。

| 件 | fixture | setup.commands | deps の egress | agent stage で確かめたこと (probe.txt) |
|---|---|---|---|---|
| Python | `tests/docker/fixtures/python-setup/` (`six==1.17.0`) | `python3 -m venv .venv`、`.venv/bin/pip install -r requirements.txt` | `pypi.org`、`files.pythonhosted.org` | `python=/workspace/repo/.venv/bin/python import=1.17.0` |
| Go | `tests/docker/fixtures/go-setup/` (`github.com/google/uuid v1.6.0`、`go.sum` は local go で生成) | `go mod download` | `proxy.golang.org`、`sum.golang.org` | `go=vet+test ok GOMODCACHE=/workspace/cache/go/pkg/mod GOPROXY=off` |

両件とも次を確かめる。
- run の status が `succeeded` で、`limits.json` の deps stage の exit code が 0。
- published branch の `probe.txt` に上の文字列がある。
- branch の tree に `.venv/` がない (`.git/info/exclude` の効果)。
- 実行中の stage container の記録と成果物に、架空の model token と GitHub token が出ない。

agent stage の probe (`tests/docker/fixtures/probe-claude/`) は、fake claude と同じ位置で動く test 用の層。
phase の中で toolchain を実行し、結果を `probe.txt` に書いて commit する。どれかが失敗すると phase が失敗し、run は blocked になる。

## 共有キャッシュの確認の要点

- deps stage と agent stage は別々の tmpfs HOME を持つ。キャッシュは workspace volume の `/workspace/cache` に置いた。
  `GOPATH=/workspace/cache/go`、`GOMODCACHE=/workspace/cache/go/pkg/mod`、`GOCACHE=/workspace/cache/go-build`、
  `GOTMPDIR=/workspace/cache/go-tmp`、`PIP_CACHE_DIR=/workspace/cache/pip`。
- agent stage は `GOPROXY=off`。module は deps stage が取り済みで、足りなければ proxy に出ず失敗する。
- agent stage の `PATH` は `/usr/local/bin:/usr/bin:/bin:/workspace/repo/.venv/bin`。
- deps stage は `.git/info/exclude` に `/.venv/` を追記する。この commit の tree に `.venv` が入らないことは試験で確かめた。
- runner の `WORKFLOW_PASSTHROUGH` に上の変数を足した。足りないと、workflow と claude の子プロセスに変数が渡らない。

## 初回の失敗と切り分け

| 試験 | 失敗の内容 | 原因 | 対応 |
|---|---|---|---|
| Go (1 回目) | `failure_code: workspace_not_ready`。agent の phase はすべて pass | probe が `go build ./...` を使い、リポジトリ直下に `aidd-go-setup` のバイナリを残した。workflow は review のあとに `git status --porcelain` が空でないと止める | probe を `go vet ./...` と `go test ./...` に変えた。workflow の動作は変えない (未追跡の生成物を残さないのは、リポジトリ側の責任) |
| 同 | (なし) | — | README に、未追跡の生成物が `workspace_not_ready` を起こすことを記した |

この失敗は試験側の不備と判断した。ホストで `go build ./...` を実行して、同じバイナリが残ることを確かめて原因を特定した。

## 未確認

- Go の `go build` (バイナリを作る) は、この試験では実行していない。`go vet` と `go test` だけ。
- workspace volume 上の `GOTMPDIR` での test バイナリの実行は、`go test` が通ったことで確かめた。`/tmp` (noexec) は使っていない。
- 実モデルは未使用 (fake claude と probe の stub)。
- Docker の別の runtime (Docker Desktop・Linux ホスト) では未確認。
- `workspace_size` (既定 2g) に対する Go の module cache と pip の使用量は未測定。
- Dockerfile の Go の取得 (`go.dev` からの tarball) は、この `scripts/build-image.sh` の実行で成功した。ほかの環境での再現は未確認。
- 同一リポジトリで複数 run が同じ cache を共有する場合は、run ごとの workspace volume のため分離される。その挙動は既存の concurrency 試験の範囲で、setup の cache については個別には確かめていない。

この文書は開発側の証拠材料であり、適合判定ではない。
