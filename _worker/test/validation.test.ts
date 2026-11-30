import { expect, test } from "vitest";
import { apps, type App } from "../src/apps";
import {
  assertResult,
  makeFixture,
  standardAnswers,
  type Payload,
} from "./fixture";

test.each(["platform", "summary", "what", "steps", "os"])(
  "T1 必須欠け %s",
  async (id) => {
    const f = makeFixture();
    const payload = await f.payload();
    delete payload.answers[id];
    expect(
      (await assertResult(await f.send(payload), 400, "not_created")).field,
    ).toBe(id);
  },
);
test.each(["platform", "summary", "what", "steps", "os"])(
  "T1 必須空白 %s",
  async (id) => {
    const f = makeFixture();
    const payload = await f.payload();
    payload.answers[id] = " \t\n ";
    expect(
      (await assertResult(await f.send(payload), 400, "not_created")).field,
    ).toBe(id);
  },
);
test.each(
  apps[0].questions
    .filter((q) => q.type !== "choice")
    .map((q) => [q.id, q.maxLength] as const),
)("T1 %s 上限 %i ちょうどと1コードポイント超え", async (id, limit) => {
  const f = makeFixture();
  const p = await f.payload();
  p.answers[id] = " 😀e\u0301" + "a".repeat(limit - 3) + " ";
  expect((await f.request("/preview", p)).status).toBe(200);
  p.answers[id] += "b";
  expect(
    (await assertResult(await f.request("/preview", p), 400, "not_created"))
      .field,
  ).toBe(id);
});
test.each([
  [
    "不正な選択肢",
    (p: Payload) => {
      p.answers.platform = "other";
    },
    "platform",
  ],
  [
    "不明なアプリ",
    (p: Payload) => {
      p.appId = "missing";
    },
    "appId",
  ],
  [
    "不正な送信ID",
    (p: Payload) => {
      p.submissionId = "short";
    },
    "submissionId",
  ],
  [
    "同意なし",
    (p: Payload) => {
      p.consent = false;
    },
    "consent",
  ],
  [
    "形の違う答え",
    (p: Payload) => {
      Object.assign(p, { answers: [] });
    },
    "answers",
  ],
] as const)("T1 %s", async (_name, change, field) => {
  const f = makeFixture();
  const p = await f.payload();
  change(p);
  expect((await assertResult(await f.send(p), 400, "not_created")).field).toBe(
    field,
  );
});
test("T1 壊れたJSON", async () => {
  const f = makeFixture();
  await assertResult(
    await f.request("/reports", undefined, { raw: "{" }),
    400,
    "not_created",
  );
});
test.each(["/preview", "/reports"])("T1 %s JSON以外は403", async (path) => {
  const f = makeFixture();
  await assertResult(
    await f.request(path, undefined, { raw: "x", contentType: "text/plain" }),
    403,
    "not_created",
  );
});
test.each(["/preview", "/reports"])(
  "T1 %s 64KiBちょうどと1バイト超え",
  async (path) => {
    const f = makeFixture();
    const p = await f.payload();
    const raw = JSON.stringify(p);
    const exact =
      raw + " ".repeat(65536 - new TextEncoder().encode(raw).length);
    expect([200, 201]).toContain(
      (await f.request(path, undefined, { raw: exact })).status,
    );
    await assertResult(
      await f.request(path, undefined, { raw: exact + " " }),
      413,
      "not_created",
    );
  },
);
test.each([
  ["/apps", "POST"],
  ["/preview", "GET"],
  ["/reports", "PUT"],
])("T1 %s %s メソッド違反", async (path, method) => {
  const f = makeFixture();
  await assertResult(
    await f.request(path, undefined, { method }),
    405,
    "not_created",
  );
});
test("T1 架空の2つ目のアプリの質問・ラベル・投稿先", async () => {
  const second: App = {
    id: "example",
    name: "Example",
    titlePrefix: "[Example]",
    labels: ["via-intake", "example"],
    questions: [
      {
        id: "summary",
        type: "line",
        required: true,
        maxLength: 40,
        ja: "概要",
        en: "Summary",
      },
      {
        id: "detail",
        type: "multiline",
        required: true,
        maxLength: 200,
        ja: "詳細",
        en: "Details",
      },
    ],
  };
  const f = makeFixture({
    apps: [...apps, second],
    settings: { ...{ REPO_EXAMPLE: "oud0n/example" } },
  });
  const response = await f.request("/apps");
  const data = await response.json<{
    apps: { id: string; issuesUrl: string; questions: unknown[] }[];
    turnstileSitekey: string;
  }>();
  expect(data.apps).toHaveLength(2);
  expect(data.apps[1]).toMatchObject({
    id: "example",
    issuesUrl: "https://github.com/oud0n/example/issues",
    questions: second.questions,
  });
  expect(data.turnstileSitekey).toBe("dummy-sitekey");
  expect(JSON.stringify(data)).not.toContain("test-client");
  const p = await f.payload({
    appId: "example",
    answers: { summary: "Different", detail: "Details" },
  });
  await assertResult(await f.send(p), 201, "created");
  expect(f.created[0]).toMatchObject({
    title: "[Example] Different",
    labels: second.labels,
  });
  expect(f.calls.at(-1)?.url.pathname).toBe("/repos/oud0n/example/issues");
});
test("T1 任意項目なし", async () => {
  const f = makeFixture();
  const p = await f.payload({ answers: standardAnswers });
  expect((await f.request("/preview", p)).status).toBe(200);
});

test.each(["\u200b", "\u2060\u0007 ", "\u202e\n\ufeff"])(
  "T1 見えない文字だけの必須は400・任意は空欄",
  async (text) => {
    const f = makeFixture();
    const preview = (answers: Record<string, string>) =>
      f.request("/preview", {
        appId: "laploupe",
        submissionId: "A".repeat(22),
        answers: { ...standardAnswers, ...answers },
      });
    const required = await preview({ summary: text });
    expect(required.status).toBe(400);
    expect(await required.json()).toMatchObject({ field: "summary" });
    const optional = await preview({ expected: text });
    expect(optional.status).toBe(200);
    expect((await optional.json<{ body: string }>()).body).not.toContain(
      "本来どうなってほしかったか",
    );
  },
);
