# コンポーネント一覧

不具合報告の受付窓口（試作）のコンポーネント。サイトの静的ページ（各アプリのサポート・製品ページ）はコンポーネントにしない。`_` で始まるフォルダは GitHub Pages（Jekyll）で配信されない（試作の計画 P1、公開後の 404 で確認）。

作業の前にこれを読み、触るコンポーネントの SPEC.md / VERIFY.md だけを開く。

| 名前 | 場所 | 目的（1行） | 使う |
|---|---|---|---|
| report-ui | `report/`・`assets/report.js`・`assets/site.css`（`.report-page`）。仕様は `_docs/report-ui/`、E2E は `_worker/e2e/` | 1画面のフォームに4項目を入力し、確認して送り、結果を出す受付画面 | intake-worker |
| intake-worker | `_worker/` | 入力を検査・整形し、Bot・連投を防ぎ、受付台帳で二重投稿を防いで GitHub に Issue を作る Workers | GitHub API、Turnstile、Durable Objects |
