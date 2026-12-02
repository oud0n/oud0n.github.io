# intake-worker 検証仕様
対象: SPEC.md（更新 2026-12-02）
実行: `cd _worker && npm test`、`npx tsc --noEmit`、`npx wrangler deploy --dry-run --env staging`・`--env production`（S3 で用意）、`npm run e2e`（S4、`e2e/`・`playwright.config.ts`）
版: Vitest は 4.1 系に固定（`@cloudflare/vitest-pool-workers` 0.23.0 が対応する範囲。このパッケージは `@cloudflare/vitest-plugin` に改名済みで、移行は別に判断する）。模擬の fetcher は受け取った設定で必ず `new Request` を作り、実行環境が受け付けない設定を見逃さない。
環境: Vitest＋`@cloudflare/vitest-pool-workers`（GitHub・Turnstile は模擬、時計は差し替え）、`wrangler dev`、試験の環境（S7）、本番（S8）

## ケース
試験の ID は計画の §6 と同じ。詳細の期待結果は計画を正本とする。

| ID | 機能 ID | 振る舞い ID | 内容 |
|---|---|---|---|
| T1 | `intake.submit`・`intake.apps` | F1・F2・F5、E1〜E3 | 4項目の必須・上限（80・80・2,000 のちょうどと1字超え）・選択肢、前の項目（`os`・`steps`・`expected`・`appVersion`・`device`・`logger`）は 400、案内が `GET /apps` に出る、状態コード、2つ目のアプリ、試験用の任意の項目 |
| T2 | `intake.preview` | F3 | 無害化（項目ごとの期待結果） |
| T3 | `intake.preview` | F3・F4 | 整形（見出しは4つの名前の日英併記で案内を含まない、試験用の任意の項目は空なら見出しごと出ない）、`/preview` と `/reports` の一致、409 |
| T4 | `intake.submit` | F9 | JWT・トークン・ヘッダ・使い回し・401 |
| T5 | `intake.submit` | F5〜F8・F10・F12、E5・E6 | 状態コードと `outcome`、台帳と照合のすべての分岐、ログに秘密が出ない |
| T6 | `intake.antispam` | F13〜F17 | Turnstile・隠し欄・入力時間・IP と1日の上限の境目・同時の要求・取り消し・alarm |
| T7 | `intake.submit` | F11 | CORS |
| T12 | 全体 | — | 案12までは試験の環境での通し。案13では試験の環境で行わず、公開後の1件（計画 S12 ⑥）で代える。T2 の入力での無害化は T2 と模擬だけ |
| T13 | 全体 | — | 案13では連投・1日の上限は試験の環境で行わず T6 の自動試験だけ。CPU は測り直さず、公開後の1件の CPU と打ち切り（1102 が出ない）だけを見る |
| T15a | 全体 | — | 案13では手元で、鍵がリポジトリ・画面の JS・`GET /apps` の応答に無いこと（文字列検索）と Workers Logs の設定が切れていることを確かめる。`wrangler tail` の確認は公開後の1件（T15b） |
| T14・T15b | 全体 | — | 公開と本番の確認 |
| T16 | 全体 | — | 型検査・リンタ・整形・`wrangler deploy --dry-run` |

## 性能の受入条件
| 機能 ID・試験 ID | 入力規模 | 測定環境・測る区間 | 回数・集計方法 | 指標と上限 | 測定方法 |
|---|---|---|---|---|---|
| `intake.submit`・T13（案12まで） | 大きい入力（案11の9項目で本文 5,674字まで確認）と短い入力 | 試験の環境・本番の Workers、使い捨ての Workers（送信処理は同じ、外部は模擬）、1リクエスト | 試験の環境で初回（JWT の署名あり）と大きい入力、本番で1回、使い捨てで30回（毎回署名、中央値・最大・10ms 超の回数） | CPU の超過による打ち切り（1102）が出ない。ときどき 10ms を超えるのは許容（計画 案12、D28・D29） | `wrangler tail` の `cpuTime`・`outcome` |
| `intake.submit`・T13（案13） | 公開後の1件（大きさは問わない）。参考: 案13の4項目で、バッククォートと見えない文字を含まない入力のとき（各項目の上限を ASCII で埋めた場合）Mac で 2,383字、ブラウザ版で 2,395字（2026-12-02 に `formatReport` で計算。答えのバッククォートの並びが長いと囲いが伸び、見えない文字は `<U+…>` になるので、整形後の本文の絶対の最大ではない） | 本番の Workers、1リクエスト（計画 S12 ⑥） | 1回。測り直しはしない（処理の形が同じで、最大の本文は案12で確かめた 5,674字より短いため。PLAN-v13 §5 T13） | CPU の超過による打ち切り（1102）が出ない（D29） | `wrangler tail` の `cpuTime`・`outcome` |

- 結果（2026-11-30〜12-01）: 試験の環境 7ms（初回）・8ms（5,674字）、本番 14ms（短い入力1件）、使い捨て30回は中央値 6ms・最大 19ms・10ms 超3回、打ち切り0回。打ち切りが起きないことの証明ではない。照合（一覧の取得）の CPU と、長いバッククォートなどで本文が膨らむ入力は測っていない
- 見直すとき: Cloudflare の警告、打ち切り、報告者からの「結果不明」の連絡（D29）
- 本番の 5,975字（S9 の Issue #2）は、答えにバッククォートの並びを含み、文字の8項目すべてで囲いが4つから6つに伸びた入力の値。9項目の上限を ASCII で埋めた場合は 5,943字で、差 32字＝8項目×4字（開きと閉じで2字ずつ）
- 上の「結果」は案12までの条件での値
- 結果（案13、2026-12-02 公開後の1件、版 fd4013c7、`s12/tail.jsonl`）: POST /reports は CPU 6ms・201、POST /preview は CPU 2ms、例外0・打ち切り（1102）0回。本文は 251字の短い入力。1件だけなので打ち切りが起きないことの証明ではない

## 未自動化
- GitHub 上の表示（T12。案13では公開後の1件で目で確かめる）

## 実行証拠
- 正本: 持ち主の手元の `notes/tasks/bug-report-intake/TASKS.json` と `work/bug-report-intake-qa/`

- S4: T8〜T11 の対応は `../_docs/report-ui/VERIFY.md`。E2E の実 Worker の入口と模擬外部サービスは `e2e/worker.ts` に限定。T16 の型検査・リンタ・整形には E2E も含め、`assets/report.js` は Prettier と `node --check` で確認。
