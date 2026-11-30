# intake-worker 検証仕様
対象: SPEC.md（更新 2026-11-29）
実行: `cd _worker && npm test`、`npx tsc --noEmit`、`npx wrangler deploy --dry-run --env staging`・`--env production`（S3 で用意）、`npm run e2e`（S4、`e2e/`・`playwright.config.ts`）
版: Vitest は 4.1 系に固定（`@cloudflare/vitest-pool-workers` 0.23.0 が対応する範囲。このパッケージは `@cloudflare/vitest-plugin` に改名済みで、移行は別に判断する）。模擬の fetcher は受け取った設定で必ず `new Request` を作り、実行環境が受け付けない設定を見逃さない。
環境: Vitest＋`@cloudflare/vitest-pool-workers`（GitHub・Turnstile は模擬、時計は差し替え）、`wrangler dev`、試験の環境（S7）、本番（S8）

## ケース
試験の ID は計画の §6 と同じ。詳細の期待結果は計画を正本とする。

| ID | 機能 ID | 振る舞い ID | 内容 |
|---|---|---|---|
| T1 | `intake.submit`・`intake.apps` | F1・F5、E1〜E3 | 検査の境目、状態コード、2つ目のアプリ |
| T2 | `intake.preview` | F3 | 無害化（項目ごとの期待結果） |
| T3 | `intake.preview` | F3・F4 | 整形、`/preview` と `/reports` の一致、409 |
| T4 | `intake.submit` | F9 | JWT・トークン・ヘッダ・使い回し・401 |
| T5 | `intake.submit` | F5〜F8・F10・F12、E5・E6 | 状態コードと `outcome`、台帳と照合のすべての分岐、ログに秘密が出ない |
| T6 | `intake.antispam` | F13〜F17 | Turnstile・隠し欄・入力時間・IP と1日の上限の境目・同時の要求・取り消し・alarm |
| T7 | `intake.submit` | F11 | CORS |
| T12・T13・T15a | 全体 | — | 試験の環境での通し・制限・CPU・秘密が出ない |
| T14・T15b | 全体 | — | 公開と本番の確認 |
| T16 | 全体 | — | 型検査・リンタ・整形・`wrangler deploy --dry-run` |

## 性能の受入条件
| 機能 ID・試験 ID | 入力規模 | 測定環境・測る区間 | 回数・集計方法 | 指標と上限 | 測定方法 |
|---|---|---|---|---|---|
| `intake.submit`・T13 | 最大の入力（各項目の上限ちょうど） | 試験の環境の Workers、1リクエスト | 初回（JWT の署名あり）と2回目以降 | CPU 10ms 以内、1102 が出ない | ダッシュボードの CPU 時間 |

## 未自動化
- GitHub 上の表示（T12、試験用リポジトリで目で確かめる）

## 実行証拠
- 正本: 持ち主の手元の `notes/tasks/bug-report-intake/TASKS.json` と `work/bug-report-intake-qa/`

- S4: T8〜T11 の対応は `../_docs/report-ui/VERIFY.md`。E2E の実 Worker の入口と模擬外部サービスは `e2e/worker.ts` に限定。T16 の型検査・リンタ・整形には E2E も含め、`assets/report.js` は Prettier と `node --check` で確認。
