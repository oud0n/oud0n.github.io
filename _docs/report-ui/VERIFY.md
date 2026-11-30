# report-ui 検証仕様
対象: SPEC.md（更新 2026-11-30）
実行: `cd _worker && npm run e2e`（既存 Chrome、trace off、skip なし）
環境: 開発の環境（`127.0.0.1:8765` の静的配信＋`wrangler dev`、Turnstile は読み込みを模擬、GitHub は模擬）

## ケース
試験の ID は計画の §6 と同じ。詳細の期待結果は計画を正本とする。

| ID | 機能 ID | 振る舞い ID | 内容 |
|---|---|---|---|
| T8 | `intake.chat` | F2〜F8 | 答える・飛ばす・直す・言語の切り替え・下書きと送信 ID・保存できない環境・壊れた下書き・キーボード・2つ目のアプリ |
| T9 | `intake.preview`・`intake.notice` | F1・F9〜F11、E2 | 注意、確認画面と投稿の一致、同意と判定、文字として表示、確認画面の失敗 |
| T10 | `intake.result` | F13〜F19、E1・E3 | 各結果の表示と状態の移り方、再送、コピー、二度押し、開き直し |
| T11 | 全体 | F12 | 見た目・コントラスト・既存ページの回帰 |

## 性能の受入条件
- 対象外（試作。応答の時間制限は intake-worker の SPEC）

## 未自動化
- 本物の Turnstile を使った操作（試験の環境 S7 で手で確かめる）

## 実行証拠
- 正本: 持ち主の手元の `notes/tasks/bug-report-intake/TASKS.json` と `work/bug-report-intake-qa/`

## ケースの対応（S4）

試験名は以下の接頭辞・内容に対応。全ケースを `npm run e2e -- --list` で列挙できる。試験本体の合否はローカル実行結果で判定する。

| ID | ファイル | 試験名・内容 |
|---|---|---|
| T8 | `e2e/report.spec.ts` | 全質問に答え任意を飛ばす、任意を含む全質問に入力、必須空白とUnicodeコードポイント上限 |
| T8 | 同上 | 直して続ける・後ろの答えを保持、直して確認へ戻る |
| T8 | 同上 | 言語切替と英語で最後まで、再読み込みで下書きと送信IDを保持、下書き消去で送信ID変更 |
| T8 | 同上 | 保存不可でも入力可能、壊れた下書きを破棄、キーボードだけで確認と送信、2つ目のアプリを選べる |
| T9 | 同上 | 入力前と確認時の注意帯、実Worker 確認画面と模擬GitHubの件名本文が完全一致 |
| T9 | 同上 | 同意とTurnstile両方が必要、文字列としてマークアップを表示、previewエラー時の再試行とコピー、preview 45秒タイムアウト |
| T10 | 同上 | 成功・受付番号・リンク・下書き削除、許可範囲外のIssue URLを表示しない、existing 内容変更 |
| T10 | 同上 | 400 / 403 / 409 / 429 IP / 429 日上限 / 502 / 503 / 504 下書き保持・判定やり直し・再送成功（各1ケース） |
| T10 | 同上 | 通信断 / CORSなし基盤1027 / 画面45秒タイムアウト 結果不明・再送成功（各1ケース） |
| T10 | 同上 | Turnstile 期限切れ・エラーで更新、Turnstile読み込み不可の案内 |
| T10 | 同上 | unknown後の再読み込みでも編集不可、Chrome再起動後も結果不明を保持、送信中に閉じて開き直すと結果不明 |
| T10 | 同上 | 結果不明中 not_created / in_progress / 429 unknown を受けても編集不可（各1ケース）、429 unknownの再開案内は再読み込み後も保持、未送信503 unknown 後は編集可、未送信400の後再読み込みでも編集可 |
| T10 | 同上 | 実Worker unknown後60秒経過の照合でIssue1件、新しい報告として送ると新ID、in_progress表示、unknown_exhausted表示・再読込保持、30日超過で新しいID・注意表示 |
| T10 | 同上 | not_created / unknown / unknown_exhausted 本文コピー完全一致（各1ケース）、二度押しで送信一回、apps失敗と既定Issues |
| T11 | `e2e/appearance.spec.ts` | 受付画面 390 / 1280 light / dark コントラスト・44px・フォーカス（4ケース、チャット・確認・成功画像） |
| T11 | 同上 | 既存画素一致（既存10 HTML × 390 / 1280 × light / dark＝40ケース、RGBA全画素一致） |
| T16 | `package.json` | `npm test`、`typecheck`、`lint`、`format:check`、`dry-run`、`e2e`（併せて staging assets の生成を確認） |

## 実行環境の設定（S4）
- `REPORT_BASE_DIR`（必須）: 基準 6a500d2 の読み取り専用ディレクトリ。
- `REPORT_ARTIFACT_DIR`: 画面の画像の保存先。未指定では `test-results/screens`。
- `playwright.config.ts`: localhost 8765（変更後）、8787（実 Worker）、8766（変更前）。`e2e/wrangler.toml`・`e2e/worker.ts` だけが模擬の fetcher・時計・試験用鍵・模擬 Issue 一覧を提供する。
- T9/T10 の実 Worker 以外では、HTTP 応答を Playwright で差し替える。ブラウザの外部要求は模擬の Turnstile スクリプトを除いて遮断する。

## レビュー後に足した試験（2026-11-30）
- T8: 保存できない通知は一度だけ／下書きを消せないときの通知
- T9: 入力したマークアップは実行されない（吹き出しと確認画面）／見出しへのフォーカスと `role="status"`
- T10: 失敗後の下書きは送信 ID と答えの両方／実 Worker で「新しい報告として送る」と別の Issue／30日の注意は再読み込み後も出て成功で消える／`in_progress` の案内は重ねない／`429 unknown` にも「ごくまれに2件」／Turnstile の読み込み失敗は間隔をあけて自動でやり直す
- T11: 自由記述中・回答済み・結果不明の画面と、入力欄などの枠のコントラスト
- 既存ページの画素比較で、一度だけ `/mtport/`（390・ライト）に26画素の差が出た。同じ試験を80回繰り返して再現せず、原因は特定できていない。条件は緩めていない
- 計画の案9: T9 注意の4行と開閉・英語、`/preview` の 429／T8 入力途中の再読み込み・言語の切り替え・直している途中・見えない文字／T10 結果不明の間の 409（再読み込み後も）／T6 `wrangler dev` での実際の alarm（`e2e/report.spec.ts`）
