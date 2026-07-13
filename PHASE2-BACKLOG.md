# Phase 2 バックログ

Phase 1 の最終レビューで ship-as-is 判定になった項目と、レビューで挙がった改善候補。

## セキュリティ・堅牢性
- [ ] `author_association` (OWNER/MEMBER/COLLABORATOR) で needs-info 再開をフィルタ (issue JSON に author は取得済み)
- [ ] poll.lock のステイル奪取 (PID 生存確認 or mtime 超過で奪う)。現状 SIGKILL/再起動で恒久停止し無音
- [ ] cmd_run: docker 起動失敗時のラベル復旧 (起動+state_write 成功後に aidd:running へ遷移、または失敗時 aidd:run へ戻す)
- [ ] config 型検証 (max_usd_per_task を文字列で書くと予算比較が常に false)
- [ ] `-e GH_TOKEN=$AP_GH_TOKEN` を値なし `-e GH_TOKEN` パススルーに (argv 経由の秘密露出を防ぐ)
- [ ] gh_transition: 一時障害時に状態ラベルが2枚付く可能性 (gh_state_label の `|| true`)

## 再現性・移植性
- [ ] Dockerfile のバージョン pin (base image / claude-code / plugins)
- [ ] .dockerignore 追加 (ビルドコンテキスト削減)
- [ ] Linux ホスト移植時の /work 所有権とバインドマウント書込

## テスト・可観測性
- [ ] timeout+kill 分岐の e2e テスト
- [ ] budget-42 の trap 経路のテスト
- [ ] claude 非ゼロ終了の経路テスト
- [ ] 恒久 gh 失敗 (Issue 削除等) で reap スキップ時に watcher.err.log へ1行出す

## 運用強化 (spec の Phase 2 布石)
- [ ] エグレスプロキシで allowlist (github.com / api.anthropic.com / パッケージレジストリ)
- [ ] GitHub App 化 (タスクごとの短命 installation token)
- [ ] クラウドランナーでの同一イメージ実行
- [ ] 要件定義からの自動化 (曖昧目標 Issue → 子 Issue 分解)
- [ ] 並列実行 (同時起動コンテナ数上限)

## コードクリーンアップ
- [ ] container_start_fg が container_start の env 配線を重複 (drift 源)
- [ ] design 再レビュー上限・予算がプロンプト内 soft enforcement のみ
