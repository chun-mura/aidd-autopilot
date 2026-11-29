# 同時実行数の設定 (`max_concurrent_runs`) 設計書

**日付**: 2026-11-30
**status**: proposed
**対象 issue**: chun-mura/aidd-autopilot#25
**前提**: main (119f125)。行番号はこの時点のもの。

## 背景

- `tick()` は再開待ちか新規の先頭1件だけを選び (`packages/core/src/controller.ts:52-85`)、`start` → `launch` → `reconcile` → `collect` を同じ呼び出しの中で待つ。run が終わるまで tick は返らない。
- tick 全体が tick lock (`apps/controller/src/main.ts:407`, `withProcessLock(..., "tick.lock")`) の中で動く。launchd/systemd は 60 秒ごとに tick を起こすが、run が動いている間の tick は lock を取れずに何もしない。
- 結果として、同時に動く run は常に1つ。複数リポジトリや Issue が溜まった状態では直列に待つ。
- 緊急停止 (`controller stop`) は tick lock を待たずに run のコンテナを消し、tick lock が空いたら自分で run を締める (`apps/controller/src/main.ts:460-537`)。run の所有者は「tick lock を持つ tick」という前提に立っている。

## 目的

- ホストの `max_concurrent_runs` (既定 1) まで、run を同時に動かす。リポジトリごとに上限を狭められる。
- 長い run の間も、次の tick が新規の Issue を dispatch できる。
- 同じ Issue を二重に dispatch しない。2つの tick が競合しても同じ。
- 同時実行数とコンテナの資源上限の積が、Docker の資源を超える設定では dispatch しない。
- 緊急停止が、並列に動いている全 run に届く。stop は lock を待たずに実行中の作業を断つ。resume の拒否条件は変えない。

## 範囲外

- 複数ホストへの分散。
- ラベルによる優先度付け。
- 常駐 daemon への移行 (launchd/systemd が 60 秒ごとに tick を起こす形は変えない)。
- `controller status` の出力の変更 (#59 が扱う)。

## 決定事項

| 項目 | 決定 | 理由 |
|---|---|---|
| 並列化の単位 | run ごとに別プロセスの worker (`controller run-worker <run_id>`)。tick が detach して起動する | 下の「並列化の単位の比較」 |
| run の所有 | worker は run lock (`<data>/<mode>/locks/<run_id>.lock` への flock) を、プロセスの寿命の間持つ | flock はプロセスが死ぬとカーネルが外す。PID の再利用や stale 判定が要らず、「lock が空いている = 持ち主の worker はいない」が常に成り立つ |
| tick lock の範囲 | 走査・引き継ぎ (adoption)・ゲート・dispatch の判断・RunRecord の作成・worker の起動まで。run の完了は待たない | 長い run の間も次の tick が dispatch できる。tick 同士の判断は今どおり直列になり、二重 dispatch の競合が起きない |
| dispatch 済みの印 | dispatch は RunRecord を `queued` で保存する (状態機械にある状態。今は未使用)。worker が `queued` → `starting` に進めてから launch する | `queued` はまだ何も起動していないので、worker が死んでも安全に引き継げる。`starting` で死んだ run は今どおり blocked にする (コンテナが起動したかどうか分からない) |
| 引き継ぎ (adoption) | tick は、作業が残っている run のうち run lock が空いているものに worker を起動する。起動済みの run (`starting`・`running`・`collecting`、cleanup 未了、通知待ち) はゲートより前、緊急停止中も行う。`queued` の run は launch すると container が起動する (実質的に新規 dispatch) ので、ゲートを全部通った後、dispatch と同じ段階でだけ worker に渡す。緊急停止は `queued` の run も今どおり締める | 今の「reconcile をゲートより前に行う」と同じ。worker が死んだ run は次の tick で引き取られる。`running`/`collecting` の run は、runner の状態がプロセスの中にしかないので、今の再起動時と同じく blocked にして片付ける (`packages/platform-docker/src/staged-runner.ts:298-302`) |
| 枠の数え方 | `queued`・`starting`・`running`・`collecting` の run と、worker が持つ run (retry の再起動中の `retry_wait`) が枠を使う | コンテナを使うのはこの状態の run。引き継いだ run も数えるので、上限を下げた直後は空きが出るまで dispatch しない |
| ホストの上限 | `max_concurrent_runs` (正の整数、既定 1) | 既定で今の挙動と同じ |
| リポジトリの上限 | `.aidd/autopilot.json` の `limits.max_concurrent_runs`。ホストの値以下。超えたら設定エラーにする (丸めない) | 他の `limits` と同じ規則 (`packages/core/src/repository-config.ts:47-50`)。宣言と実効値が食い違わない。エラーの扱い (その Issue を blocked) も同じ |
| 優先順位 | ① 期限の来た `retry_wait` (`next_attempt_at` の早い順) ② 回答の付いた `aidd:needs-info` ③ `aidd:run` (Issue の作成日時の古い順、リポジトリをまたいで) | 再開待ちを優先する今の方針を保つ。ラベルでの優先度は付けない (所有者の判断) |
| 先頭詰まり | リポジトリの上限で入らない Issue は飛ばし、後ろの別リポジトリの Issue を入れる | 1つのリポジトリが混んでいても、他のリポジトリを止めない |
| 二重 dispatch の防止 | ① tick lock で dispatch の判断を直列にする ② 終端でない RunRecord がある Issue は dispatch しない ③ worker が `aidd:running` を付けて一覧から外す ④ 1つの run を動かすのは run lock を持つ worker だけ | ②は RunRecord の保存と label の変更の間でプロセスが死んでも効く。④は同じ run に worker を2回起動しても、2つ目は lock が取れずに何もしない |
| 資源の検査 | `max_concurrent_runs` が 2 以上のとき、dispatch ゲートで、その数 × 1 run あたりの上限 (stage コンテナ + proxy + holder 2つ) が `docker info` の `NCPU`・`MemTotal` を超えたら dispatch を拒否する。1 のときは検査しない | macOS ではコンテナは Docker の VM で動くので、`os.cpus()`・`os.totalmem()` ではなく VM の値を見る。`--cpus`・`--memory` は上限で予約ではないので、既定の 1 で検査すると今まで動いていた小さな VM を止めてしまう。reconcile と引き継ぎは拒否しない |
| 緊急停止 | marker を先に書く (今どおり)。run ごとに run lock を取れたら stop が自分で締め、worker が持っていたらその run のコンテナを消して worker に締めさせる。tick lock は待たない | worker は collect の失敗で marker を見つけ、run を stop の理由で blocked にする (今の tick と同じ経路)。stop は全 run を1回ずつ見て、worker が持つ run が残る間だけ待つ |
| worker のログ | `<data>/<mode>/logs/<run_id>.log` (0600) | detach した worker は launchd/systemd の stdout/stderr を引き継がない。run ごとに分けると、どの run の失敗か分かる |
| launchd/systemd | plist に `AbandonProcessGroup`、service に `KillMode=process` | tick が終わったときに、tick が起動した worker を巻き込んで kill させない。systemd は既定で cgroup ごと kill するため、detach (setsid) だけでは足りない |
| dry-run | worker を起動せず、同じ run lock の下で同じプロセスの中で動かす | shadow の予測はプロセスのメモリにある。dry-run の出力をそのまま返すため |

### 並列化の単位の比較

**採用: run ごとに別プロセスの worker**

- 1つの run のクラッシュ・メモリ超過・ハングが、他の run を巻き込まない。
- tick は今どおり短命のプロセス。launchd/systemd の 60 秒の起動はそのまま使え、常駐 daemon を足さない。
- 所有権が run 単位の flock で表せる。引き継ぎの条件は「run lock が空いている、かつ作業が残っている」だけ。
- `StagedDockerRunner` は run の状態をプロセスのメモリに持つ (`packages/platform-docker/src/staged-runner.ts:232`)。プロセスと run が1対1なら、この前提がそのまま保たれる。
- 新しいコードを配置しても、動いている worker は起動したときのコードで最後まで走る。今の「tick が終わるまで古いコード」と同じ。

**採らなかった案: 1つの controller プロセスの中で並列 (`Promise` で複数の run を待つ)**

- tick が一番長い run と同じだけ生きる。tick lock を持ち続けると次の tick が dispatch できず、目的を満たさない。tick lock を途中で外すと、run の所有者が「生きている tick プロセス」になり、その所有を表す仕組み (run ごとの lock) が結局要る。
- そのプロセスが1つ落ちると N 個の run が同時に止まる。
- 常駐 daemon にすれば tick の重なりは無くなるが、launchd/systemd の設定・監視・再起動の扱いが増え、今の運用 (60 秒ごとの oneshot) から外れる。

## 流れ

### tick (`controller tick`、tick lock の中)

1. RunRecord を走査する (壊れた record は今どおり隔離する)。
2. **引き継ぎ (起動済みの run)**: 作業が残っていて run lock が空いている run のうち、`queued` 以外 (通知待ちの `queued` は含む) に worker を起動する。
3. 緊急停止の marker があれば、ここで dispatch を拒否する。
4. 既存のゲート (release 設定、container runtime、image digest、workspace、`.aidd/autopilot.json`、ruleset) に、**資源の検査**を足す。
5. RunRecord を読み直し、run lock が空いている `queued` の run に worker を起動する (枠は既に使っている)。run lock を確かめ直して、`Controller.dispatch` に渡す。`dispatch` は優先順位の順に枠を埋め、run id を返す。
   - `retry_wait` の run は record を変えずに id だけ返す (relaunch は worker が `retry` で行う)。
   - Issue は `queued` の RunRecord を保存して id を返す。回答の付いた needs-info の Issue は、今どおり質問回数を確かめてから `aidd:run` に戻す。
6. 返った run ごとに worker を起動する。worker が run lock を取ったと IPC で知らせるまで待ってから、次へ進む。

worker の起動は `spawn(process.execPath, [main.js, "run-worker", runId], { detached: true, stdio: ["ignore", log, log, "ipc"] })`。設定ファイルのパスは環境変数で渡す。worker が知らせずに終わるか 30 秒たったら、その run の起動を失敗として stderr に出し、tick は 1 で終わる。run は次の tick で引き継がれる。

### worker (`controller run-worker <run_id>`)

1. run lock を取る。取れなければ (別の worker が持っている) 「busy」を知らせて 0 で終わる。
2. 取れたら「ready」を知らせ、`Controller.advance(runId)` を呼ぶ。
   - `queued`: `starting` に進めて保存し、request を書き、`aidd:running` を付けて launch する。以降は今の `launch` → `reconcile` と同じ。
   - `retry_wait`: 今の `retry`。
   - それ以外: 今の `reconcile`。
3. 終わったら run lock を外して終わる。失敗はログに出し、RunRecord の `transient_failures` に数える (今どおり)。

緊急停止の確認は今の位置のまま (launch の直前、各 stage の前、publish の前、done の前)。worker はそれぞれ自分の run について確かめる。

### 緊急停止 (`controller stop`)

1. marker を書く (今どおり、id は stop の間固定)。
2. 毎回の巡回で、tick lock が取れたら取って (壊れた record の隔離と `marker_read_under_lock` のため)、取れなければ取らずに、終わっていない run を1つずつ見る。
   - run lock が取れた: stop が `stopRun` で締める (コンテナを消してから blocked を通知する。今どおり)。
   - worker が持っている: その run の execution id ごとにラベル付きのコンテナを消す。worker の collect が失敗し、worker が stop の理由で blocked にする。
3. worker が持つ run が残っていなければ終わる。残っていれば待ち時間 (既定 30 秒) まで巡回を繰り返し、それでも残る run を `pending_runs` に出して 1 で終わる。

stop は tick lock も run lock も待たない。lock が取れないことは、作業を断つ (コンテナを消す) ことを妨げない。

### resume

変えない。終わっていない run (`queued` を含む) かラベル付きの Docker の資源が残っていれば拒否する。

## 資源の検査

1 run が同時に使う資源の上限 (今の runner の起動引数から):

| コンテナ | CPU | メモリ |
|---|---|---|
| stage (seed/deps/agent/ingest/publish のどれか1つ) | `container_cpus` | `container_memory` |
| egress proxy (stage ごとに1つ) | 1 | 256 MiB |
| volume holder × 2 | 0.1 × 2 | 64 MiB × 2 |

`max_concurrent_runs` が 2 以上で、その数 × (この合計) が `docker info` の `NCPU` か `MemTotal` を超えたら、`Dispatch refused: max_concurrent_runs (N) × per-run limits needs X CPUs and Y bytes, but Docker has ...; lower max_concurrent_runs, container_cpus or container_memory` で拒否する。値の出所は `platform-docker` の1か所にまとめ、runner の起動引数と食い違わないようにする。

## 部品

| 部品 | 場所 | 変更 |
|---|---|---|
| `Controller.dispatch` / `Controller.advance` | `packages/core/src/controller.ts` | `tick` を2つに分ける。`dispatch` は枠と優先順位を決めて RunRecord を書くだけで、コンテナを起動しない |
| `resolveRepositoryConfig` | `packages/core/src/repository-config.ts` | `limits.max_concurrent_runs` を受け入れ、ホストの値と比べる |
| `repositoryConfigSchema` | `packages/contracts/src/schemas.ts` | `limits.max_concurrent_runs` (1 以上の整数) |
| `GitHubIssueSource.listQueued`/`listResumable` | `packages/adapter-github` | 作成日時の古い順に、リポジトリをまたいで並べて返す |
| `runResourceDemand` / `readDockerHostResources` | `packages/platform-docker` | 1 run の資源上限と `docker info` の読み取り |
| run lock・worker の起動 | `apps/controller/src/run-worker.ts` (新規) | flock の run lock、detach した worker の起動と IPC の待ち合わせ |
| `max_concurrent_runs`・資源の検査 | `apps/controller/src/config.ts` | ホスト設定と `assertHostCapacity` |
| tick・stop・`run-worker` | `apps/controller/src/main.ts` | 上の流れ |
| prune | `apps/controller/src/prune.ts` | 消す run の lock file とログも消す |
| launchd/systemd | `launchd/`, `systemd/` | `AbandonProcessGroup`、`KillMode=process` |

## 試験

- core: 上限まで複数件 dispatch する / リポジトリの上限 / 優先順位 (retry → needs-info → queued) / 先頭詰まりしない / 終端でない RunRecord のある Issue を dispatch しない (label の変更が失敗した後も) / 2回続けて dispatch しても同じ Issue が1回だけ / `queued` の run を `advance` で launch する / 引き継いだ `starting` を blocked にする。
- apps: 2つの tick を同時に走らせても同じ Issue の RunRecord は1つ / 引き継ぎは run lock が空いている run だけ / ゲートが閉じている間は `queued` の run を launch せず、起動済みの run だけ引き継ぐ / 単一 run は資源の検査で拒否しない / worker は run lock が取れなければ何もしない / stop は worker が持つ run のコンテナを消し、`pending_runs` に出す / 資源の検査の拒否 / `max_concurrent_runs` の設定の検証 / worker の起動の IPC 待ち合わせとタイムアウト。
- e2e: fixture で 2 件の Issue が `max_concurrent_runs: 2` で同時に launch され、両方が終端になる。
- docker (`npm run test:docker`、手元で実行): `max_concurrent_runs: 2` で 2 件の run が同時に agent stage にいて、両方が PR まで進む / 2 件が動いている間の stop で両方が blocked になり、ラベル付きの資源が残らない。

## リスク

- worker は controller のトークンと model のトークンを持つホストのプロセスで、tick と同じ権限で動く。コンテナに渡すものは変えない (stage ごとに stdin で渡す)。
- worker を detach するので、launchd/systemd の unit を止めても worker は止まらない。止めるには `controller stop` を使う (今も、unit を止めても動いている tick は止まらないので、運用は同じ)。
- `max_concurrent_runs` を上げると、model API の使用量と GitHub API の呼び出しが比例して増える。1件あたりの上限 (`max_usd_per_task`) は変えないが、同時に使う額の上限は `max_concurrent_runs` × `max_usd_per_task` になる。
