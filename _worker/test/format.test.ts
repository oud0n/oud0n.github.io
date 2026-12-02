import { expect, test } from "vitest";
import { apps } from "../src/apps";
import { formatReport, marker } from "../src/format";
import { validateReport } from "../src/validation";
import {
  assertResult,
  makeFixture,
  optionalApp,
  standardAnswers,
} from "./fixture";

test.each([
  "@someone",
  "#1",
  "oud0n/x#1",
  "https://example.invalid",
  "![x](http://example.invalid)",
  "<img onerror>",
  "<details>",
  "[a](javascript:…)",
  ":smile:",
])("T2 %s は文字のままコードブロック内", async (literal) => {
  const f = makeFixture();
  const p = await f.payload({ answers: { ...standardAnswers, what: literal } });
  const result = await f.request("/preview", p);
  const value = await result.json<{ body: string }>();
  expect(value.body).toContain("\n````text\n" + literal + "\n````\n");
});
test("T2 3連・4連バッククォートより長いフェンス", async () => {
  const f = makeFixture();
  const what = "before\n```\n````\nafter";
  const p = await f.payload({ answers: { ...standardAnswers, what } });
  expect(formatReport(validateReport(p, apps)).body).toContain(
    "`````text\n" + what + "\n`````",
  );
});
test("T2 双方向・ゼロ幅文字を可視化し改行と制御文字を整形", async () => {
  const f = makeFixture();
  const p = await f.payload({
    answers: { ...standardAnswers, what: "a\u202eb\u200bc\r\nd\r\te\u0000f" },
  });
  expect(formatReport(validateReport(p, apps)).body).toContain(
    "a<U+202E>b<U+200B>c\nd\n\tef",
  );
});
test("T2 件名の改行・制御・双方向・ゼロ幅文字除去", async () => {
  const f = makeFixture();
  const p = await f.payload({
    answers: { ...standardAnswers, summary: "a\nb\u0000c\u202ed\u200be" },
  });
  expect(formatReport(validateReport(p, apps)).title).toBe(
    "[不具合 / Bug] abcde",
  );
});
test("T2 最大長の全項目を整形", async () => {
  const f = makeFixture();
  const answers = { ...standardAnswers } as Record<string, string>;
  for (const q of apps[0].questions)
    if (q.type !== "choice") answers[q.id] = "😀".repeat(q.maxLength);
  const p = await f.payload({ answers });
  expect((await f.request("/preview", p)).status).toBe(200);
});
test("T3 日英併記・照合行・見出しは概要 / Description", async () => {
  const f = makeFixture();
  const p = await f.payload({
    answers: { ...standardAnswers, platform: "browser" },
  });
  const { title, body } = formatReport(validateReport(p, apps));
  expect(title).toBe("[不具合 / Bug] Report summary");
  expect(body).toContain("### 概要 / Description");
  expect(body).toContain("ブラウザ版 / Browser");
  expect(body.endsWith(marker(p.submissionId))).toBe(true);
});
test("T3 本文の見出しは4つの名前だけで案内を含まない", async () => {
  const f = makeFixture();
  const p = await f.payload();
  const { body } = formatReport(validateReport(p, apps));
  const headings = body.split("\n").filter((line) => line.startsWith("### "));
  expect(headings).toEqual([
    "### プラットフォーム / Platform",
    "### バージョン / Version",
    "### タイトル / Title",
    "### 概要 / Description",
  ]);
  for (const q of apps[0].questions)
    if (q.hint) {
      expect(body).not.toContain(q.hint.ja);
      expect(body).not.toContain(q.hint.en);
    }
});
test.each(["", "  ", "\u200b"])(
  "T3 試験用の任意の項目が空（%j）なら見出しごと出ない",
  async (text) => {
    const f = makeFixture({ apps: [optionalApp] });
    const p = await f.payload({
      answers: { ...standardAnswers, logger: text },
    });
    const { body } = formatReport(validateReport(p, [optionalApp]));
    expect(body).not.toContain("計測器");
    const filled = await f.payload({
      answers: { ...standardAnswers, logger: "GPS" },
    });
    expect(formatReport(validateReport(filled, [optionalApp])).body).toContain(
      "### 計測器 / Logger\n\n````text\nGPS\n````",
    );
  },
);
test("T3 previewからreportsの件名・本文が完全に一致", async () => {
  const f = makeFixture();
  const p = await f.payload();
  const preview = await (
    await f.request("/preview", p)
  ).json<{ title: string; body: string; hash: string }>();
  await assertResult(
    await f.send({ ...p, hash: preview.hash }),
    201,
    "created",
  );
  expect(f.created[0]).toMatchObject({
    title: preview.title,
    body: preview.body,
  });
});
test("T3 確認後の内容変更は409・台帳予約なし", async () => {
  const f = makeFixture();
  const p = await f.payload();
  const changed = { ...p, answers: { ...p.answers, what: "Changed" } };
  await assertResult(await f.send(changed), 409, "not_created");
  expect(f.githubCalls()).toBe(0);
  await assertResult(await f.send(p), 201, "created");
});
