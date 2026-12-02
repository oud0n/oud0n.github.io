# intake-worker 機能仕様
目的: 受付画面からの報告を検査・整形し、Bot と連投を防ぎ、受付台帳で二重投稿を防いで、GitHub App で Issue を作る Cloudflare Workers
状態: 公開済み（案13の質問、2026-12-02 に版 fd4013c7 を配置。最初の公開は 2026-11-30）。検証の状態は実行証拠の正本を見る
更新: 2026-12-02
承認: 計画 案12（2026-12-01 持ち主承認、D30。T13 の CPU の条件 D29 を含む）と案13（2026-12-02 持ち主承認、D36。質問は `PLAN-v13.md` §2・§4）。案13に書いていない所は案12のまま。詳細の正本は計画の §3.1・§3.4・§3.6・§4（持ち主の手元の `notes/tasks/bug-report-intake/PLAN.md`・`PLAN-v13.md`）。ここには振る舞いの ID と要点だけを置く。

## 機能との対応

| 機能 ID | この単位の振る舞い ID | 他単位との境界 |
|---|---|---|
| `intake.apps` | F1・F2 | report-ui が使う |
| `intake.preview` | F3・F4 | 整形の正本 |
| `intake.submit` | F5〜F12、E1〜E6 | GitHub API |
| `intake.antispam` | F13〜F17 | Turnstile、受付台帳（状態の所有者） |

## 入力
- `GET /apps`、`POST /preview`、`POST /reports`、`OPTIONS`。POST は `application/json`、64KB まで
- 環境の設定: `REPO_<アプリID>`・`ALLOWED_ORIGINS`・`TURNSTILE_HOSTNAMES`・`TURNSTILE_SITEKEY`・しきい値
- secret: `GITHUB_APP_CLIENT_ID`・`GITHUB_APP_INSTALLATION_ID`・`GITHUB_APP_PRIVATE_KEY`（PKCS#8）・`TURNSTILE_SECRET`・`IP_HASH_SECRET`

## 出力
- JSON（状態コード・`outcome`・受付番号＝Issue 番号・Issue の URL・件名・本文・ハッシュ・理由）

## 保存と適用条件
- 受付台帳（Durable Object、1つ）: 送信 ID ごとの状態（処理中・照合中・結果不明・作成済み）・ハッシュ・Issue 番号と URL・最初の予約の時刻・状態の更新時刻・枠の日付・照合の回数（30日で消す、IP は持たない）／IP の鍵（HMAC）と受付の時刻（1時間たったら使わず alarm で消す）／UTC の日付ごとの件数（翌々日に消す）
- `/preview` の制限（別の Durable Object、IP ごと）
- 環境: 開発（`wrangler dev`）・試験（`[env.staging]`、受付画面の写しも配信）・本番（`[env.production]`）

## 振る舞い
- F1: `apps.ts` にアプリごとの質問（ID・名前の日英・省略できる案内 `hint` の日英・種類・必須・選択肢・上限）・件名の前置き・ラベル。投稿先は環境の設定。LapLoupe は4項目（`platform` 選択・`version` 80字・`summary` 80字・`what` 2,000字、すべて必須）
- F2: `GET /apps` は質問（案内を含む）・サイトキー・Issues 一覧の URL を返す（鍵などは返さない）
- F3: 整形: 件名 `[不具合 / Bug] <summary>`（改行・制御・双方向・ゼロ幅文字を除く）。本文は質問の名前の日英の見出し（例 `### 概要 / Description`。案内は出さない）、答えは入力より長いフェンスのコードブロック、本文の双方向・ゼロ幅文字は `<U+…>` の表記、末尾に照合用の行（送信 ID）
- F4: `POST /preview` は件名・本文と SHA-256 を返し、保存しない
- F5: `POST /reports` の順: 検査 → 隠し欄と入力時間 → Turnstile（`hostname`・`action`）→ ハッシュの一致 → 台帳 `begin` → トークン → （照合中のときだけ）一覧で照合 → 作成 → 台帳 `finish`
- F6: `begin`: 作成済みは GitHub に問い合わせず `existing`／処理中・照合中・結果不明の60秒以内は 409 `in_progress`／それを過ぎたら照合中にして回数を足す（3回まで、超えたら 409 `unknown_exhausted`）／新しい送信 ID は IP の制限と1日の上限を見て予約
- F7: 照合: 一覧を全ページ（10秒・10ページまで）たどり、同じ送信 ID の Issue があれば `existing`。無ければ枠の日付が今日でなければ今日へ移して（今日が30件なら 429 `unknown`）作成へ
- F8: `finish`: 成功 → 作成済み／作られていない → 新しい送信 ID は予約を取り消す、照合中は結果不明に戻す／結果が分からない → 結果不明。2回失敗したら 503/504 `unknown`
- F9: GitHub App: JWT（RS256、`iat` は60秒前、`exp` は9分後）、インストールのトークンを対象リポジトリと Issues 書き込みに絞って要求、使い回しと期限前の作り直し、401 で1回だけ作り直し、`User-Agent` などのヘッダ
- F10: 時間制限: Turnstile 5秒、トークン 5秒、一覧 10秒、作成 10秒
- F11: CORS: 許可した Origin だけ。すべての応答に CORS のヘッダと `Vary: Origin`
- F12: 状態コードと `outcome` は計画 §3.4 の表のとおり
- F13: Turnstile をサーバーで照合（`hostname`・`action`）
- F14: 隠し欄・入力開始から0秒以上3秒未満は 403（汎用の文言）。差が負（端末の時計が進んでいる）なら入力時間は判定しない
- F15: IP ごと: `/reports` の新しい送信 ID は60秒に1件・1時間に5件、`/preview` は60秒に10件
- F16: 1日30件（UTC）。処理中・照合中・結果不明・作成済みの合計
- F17: 拒否した要求は数えない。しきい値は環境の設定

## エラー
- E1: 形・項目の違反 → 400（項目名つき。今の質問に無い項目、例えば前の `os`・`steps` も 400）
- E2: 許可外の Origin・JSON 以外・Turnstile・隠し欄・入力時間 → 403
- E3: メソッド → 405、64KB 超え → 413
- E4: 連投・1日の上限 → 429（`not_created` か `unknown`）
- E5: GitHub・トークン・台帳・Turnstile の不調 → 502/503（`not_created` は予約を取り消せたときだけ）
- E6: 作成の結果が分からない → 504 `unknown`

## 取消し・中断・競合
- 同じ送信 ID の同時の要求は台帳が1つずつ処理する（F6）。Workers が途中で止まった処理中・照合中は60秒後の再送で照合に回る。
- GitHub が60秒より遅れて作った Issue は二重になりうる（試作では受け入れ。計画 D16）。

## 依存
- 使う: GitHub REST API、Turnstile `siteverify`、Durable Objects
- 使われる: report-ui

## 対象外
- 返信の受付、添付ファイル、Durable Objects が使えない場合の KV 版（使えなければ持ち主に相談。計画 D15）

## 決定
- 2026-12-02: 質問を4項目にし、型に案内 `hint` を足す（案13、D33〜D36）。検査・整形・台帳などの処理は変えない。`heading` の型は `format.ts` が読むので残す（使う質問は無い）
- 2026-12-01: CPU がときどき 10ms を超えるのは許容し、打ち切り（1102）が出ないことを条件にする（D29）
- 2026-11-30: GitHub App でラベルが付く・件名の `#番号` はリンクにならない（計画 P3、試験の環境で確認）
- 2026-11-30: GitHub への要求は `redirect: "manual"`（Workers は `"error"` を受け付けない）。3xx は成功にしない
- 2026-11-30: 台帳の接続（stub）は呼び出しごとに取り直す（例外のあと壊れたままになりうるため）
- 2026-11-30: 照合の印は、コードブロックの外の1行と完全一致で探す。見つけたらページ送りを止める
- 2026-11-29: Durable Objects は無料プランで使える・署名の CPU は上限内（計画 S2）
- 2026-11-29: 二重投稿と連投・1日の上限は1つの受付台帳にまとめる（同時の要求でも正しく数えるため）

## 未決事項
- 2つ目のアプリを足す前に必須: 台帳に最初のアプリを持たせ、同じ送信 ID で別のアプリが送られたら拒否する（D19 P7）
