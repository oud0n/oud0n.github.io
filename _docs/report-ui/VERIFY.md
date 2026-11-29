# report-ui 検証仕様
対象: SPEC.md（更新 2026-11-29）
実行: `cd _worker && npx playwright test`（S4 で用意）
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
