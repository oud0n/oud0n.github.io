import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  test,
  chromium,
  expect,
  type Page,
  type Route,
  type BrowserContext,
  type APIRequestContext,
} from "@playwright/test";
import { apps } from "../src/apps";

const api = "http://127.0.0.1:8787";
const storage = "oudon-report-draft";
const config = {
  apps: apps.map((a) => ({
    id: a.id,
    name: a.name,
    questions: a.questions,
    issuesUrl: "https://github.com/oud0n/report-intake-test/issues",
  })),
  turnstileSitekey: "mock-sitekey",
};
const formatted = {
  title: "[不具合 / Bug] Example",
  body: "Report example\n\nReference",
  hash: "a".repeat(64),
};
const success = {
  outcome: "created",
  receiptNumber: 1,
  issueUrl: "https://github.com/oud0n/report-intake-test/issues/1",
};
const script = `window.verification = { resets: 0, options: null }; window.turnstile = {
  render(node, options) { verification.options = options; const button = document.createElement("button"); button.textContent = "Mock verification"; button.type = "button"; button.addEventListener("click", () => options.callback("mock-token")); node.append(button); return "mock"; },
  reset() { verification.resets++; },
  remove() {}
};`;
type Draft = {
  submissionId: string;
  state: string;
  sending: boolean;
  idAt: number;
  startedAt: number;
  answers: Record<string, string>;
};
const draft = (page: Page) =>
  page.evaluate<Draft>(`JSON.parse(localStorage.getItem("${storage}"))`);
const pick = (page: Page, id: string) => page.locator("#" + id);

const corsHeaders = {
  "Access-Control-Allow-Origin": "http://127.0.0.1:8765",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};
async function routeApi(
  page: Page,
  path: string,
  handler: (route: Route) => void | Promise<void>,
) {
  await page.route(api + path, async (route) => {
    if (route.request().method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: corsHeaders });
      return;
    }
    await handler(route);
  });
}

async function setup(context: BrowserContext, real = false, moreApps = false) {
  // Browser requests never use the real external services, including from the mock widget.
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === "challenges.cloudflare.com") {
      await route.fulfill({
        contentType: "application/javascript",
        body: script,
      });
      return;
    }
    if (url.hostname !== "127.0.0.1") {
      await route.abort();
      return;
    }
    if (url.port !== "8787" || real) {
      await route.continue();
      return;
    }
    if (route.request().method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: corsHeaders });
      return;
    }
    const data =
      url.pathname === "/apps"
        ? {
            ...config,
            apps: moreApps
              ? [
                  ...config.apps,
                  { ...config.apps[0], id: "second", name: "Second app" },
                ]
              : config.apps,
          }
        : url.pathname === "/preview"
          ? formatted
          : success;
    await route.fulfill({
      json: url.pathname === "/apps" ? { ...config, ...data } : data,
      status: url.pathname === "/reports" ? 201 : 200,
      headers: corsHeaders,
    });
  });
}
async function open(page: Page) {
  await page.goto("/report/");
  await expect(pick(page, "clear")).toBeVisible();
}
async function fill(page: Page, summary = "Example", platformSelected = false) {
  await fillAnswers(page, summary, platformSelected);
  await expect(pick(page, "preview-title")).toBeVisible();
}
async function fillAnswers(
  page: Page,
  summary = "Example",
  platformSelected = false,
) {
  if (!platformSelected) await pick(page, "choice-mac").click();
  for (const value of ["macOS", summary, "Observed", "Steps"]) {
    await pick(page, "answer").fill(value);
    await pick(page, "next").click();
  }
  await pick(page, "skip").click();
  await pick(page, "skip").click();
  await pick(page, "skip").click();
  await pick(page, "skip").click();
}
async function verify(page: Page) {
  await pick(page, "consent").check();
  await page.getByRole("button", { name: "Mock verification" }).click();
  await expect(pick(page, "submit")).toBeEnabled();
}
async function send(page: Page) {
  await verify(page);
  await pick(page, "submit").click();
}
async function mockReport(page: Page, status: number, result: object) {
  await routeApi(page, "/reports", (route) =>
    route.fulfill({
      status,
      json: result,
      headers: corsHeaders,
    }),
  );
}
async function control(
  request: APIRequestContext,
  name: string,
  data?: object,
) {
  const response = await request.post(api + "/__e2e/" + name, { data });
  expect(response.ok()).toBeTruthy();
}
async function expectLocked(page: Page) {
  await expect(pick(page, "new-report")).toBeVisible();
  await expect(pick(page, "back")).toHaveCount(0);
  expect((await draft(page)).state).not.toBe("unsent");
}
async function expectReceipt(page: Page) {
  await expect(page.getByRole("heading", { name: /#1/ })).toBeVisible();
}

test("T8 全質問に答え任意を飛ばす", async ({ page, context }) => {
  await setup(context);
  await open(page);
  await fill(page);
  expect((await draft(page)).answers).toEqual({
    platform: "mac",
    summary: "Example",
    what: "Observed",
    steps: "Steps",
    expected: "",
    appVersion: "",
    os: "macOS",
    device: "",
    logger: "",
  });
});
test("T8 直して続ける・後ろの答えを保持", async ({ page, context }) => {
  await setup(context);
  await open(page);
  await fill(page);
  await pick(page, "back").click();
  await pick(page, "edit-summary").click();
  await pick(page, "answer").fill("Changed");
  await pick(page, "next").click();
  await expect(pick(page, "answer")).toHaveValue("Observed");
  expect((await draft(page)).answers.steps).toBe("Steps");
});
test("T8 直して確認へ戻る", async ({ page, context }) => {
  await setup(context);
  await open(page);
  await fill(page);
  await pick(page, "back").click();
  await pick(page, "edit-summary").click();
  await pick(page, "answer").fill("Changed");
  await pick(page, "return-preview").click();
  await expect(pick(page, "preview-title")).toBeVisible();
  expect((await draft(page)).answers.summary).toBe("Changed");
});
test("T8 言語切替と英語で最後まで", async ({ page, context }) => {
  await setup(context);
  await open(page);
  await pick(page, "choice-browser").click();
  await pick(page, "en").click();
  await expect(page.getByText("Browser", { exact: true })).toBeVisible();
  await fill(page, "Example", true);
  expect((await draft(page)).answers.platform).toBe("browser");
  await expect(
    page.getByRole("heading", { name: "Review your report" }),
  ).toBeVisible();
});
test("T8 再読み込みで下書きと送信IDを保持", async ({ page, context }) => {
  await setup(context);
  await open(page);
  await pick(page, "choice-mac").click();
  const before = await draft(page);
  await page.reload();
  await expect(pick(page, "answer")).toBeVisible();
  expect(await draft(page)).toEqual(before);
});
test("T8 下書き消去で送信ID変更", async ({ page, context }) => {
  await setup(context);
  await open(page);
  const before = await draft(page);
  await pick(page, "clear").click();
  const after = await draft(page);
  expect(after.submissionId).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(after.submissionId).not.toBe(before.submissionId);
});
test("T8 保存不可でも入力可能", async ({ page, context }) => {
  await context.addInitScript(
    "Storage.prototype.setItem = () => { throw new Error('disabled'); };",
  );
  await setup(context);
  await open(page);
  const notice = page.getByText("この環境では下書きを保存できません。");
  await expect(notice).toHaveCount(1);
  await pick(page, "choice-mac").click();
  await expect(notice).toHaveCount(0);
  await fill(page, "Example", true);
  await expect(notice).toHaveCount(0);
});
// A draft can be saved but neither removed nor emptied.
const failRemove =
  "Storage.prototype.removeItem = () => { throw new Error('disabled'); };";
const keepStorage =
  failRemove +
  "const set = Storage.prototype.setItem; Storage.prototype.setItem = function (key, value) { if (!value) throw new Error('disabled'); set.call(this, key, value); };";
test("T8 下書きを消せないときは残る可能性を伝える", async ({
  page,
  context,
}) => {
  await context.addInitScript(keepStorage);
  await setup(context);
  await open(page);
  await fill(page);
  await send(page);
  await expectReceipt(page);
  await expect(
    page.getByText("下書きを消せませんでした", { exact: false }),
  ).toBeVisible();
  await expect(page.getByText("下書きを保存できません")).toHaveCount(0);
});
test("T8 壊れた下書きを破棄", async ({ page, context }) => {
  await context.addInitScript(`localStorage.setItem("${storage}", "{broken")`);
  await setup(context);
  await open(page);
  expect((await draft(page)).answers).toEqual({});
});
test("T8 キーボードだけで確認と送信", async ({ page, context }) => {
  await setup(context);
  await open(page);
  await expect(pick(page, "choice-mac")).toBeFocused();
  await page.keyboard.press("Enter");
  // Enter in a single-line field moves on without the button.
  await page.keyboard.insertText("macOS");
  await page.keyboard.press("Enter");
  for (const value of ["Example", "Observed", "Steps"]) {
    await page.keyboard.insertText(value);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
  }
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
  }
  await expect(pick(page, "preview-title")).toBeVisible();
  // Advance through the preview controls in document order.
  for (let i = 0; i < 40; i++) {
    if (
      await pick(page, "consent").evaluate(
        (n) => n === n.ownerDocument.activeElement,
      )
    )
      break;
    await page.keyboard.press("Tab");
  }
  await expect(pick(page, "consent")).toBeFocused();
  await page.keyboard.press("Space");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expectReceipt(page);
});
test("T8 2つ目のアプリを選べる", async ({ page, context }) => {
  await setup(context, false, true);
  await open(page);
  await page.getByRole("button", { name: "Second app" }).click();
  await expect(page.getByRole("heading", { name: "Second app" })).toBeVisible();
  expect((await draft(page)).answers).toEqual({});
  await expect(pick(page, "choice-mac")).toBeVisible();
});
test("T9 入力前と確認時の注意帯", async ({ page, context }) => {
  await setup(context);
  await open(page);
  const checkNotice = async () => {
    await expect(page.locator(".report-notice")).toHaveCount(1);
    for (const content of [
      "誰でも見られる場所（GitHub）",
      "下書きを消す",
      "BOT対策のため、IPアドレスを取得します。公開はしません。",
      "氏名",
    ])
      await expect(
        page.locator(".report-notice li").filter({ hasText: content }),
      ).toBeVisible();
    await expect(page.locator(".report-notice li")).toHaveCount(4);
    const more = page.locator(".report-notice details p");
    await expect(more.first()).toBeHidden();
    await page.locator(".report-notice summary").focus();
    await page.keyboard.press("Enter");
    await expect(more.first()).toContainText("外部サービス（Cloudflare）");
    await expect(more.first()).toContainText("1時間を過ぎた記録は使わず");
    await expect(more.nth(1)).toContainText("report-intake-test");
    await expect(page.locator(".report-notice a")).toHaveCount(2);
    await expect(page.locator(".report-notice a").first()).toBeVisible();
  };
  await checkNotice();
  await fill(page);
  await expect(page.locator("#preview-title")).toBeVisible();
  await checkNotice();
});
test("T9 実Worker 確認画面と模擬GitHubの件名本文が完全一致", async ({
  page,
  context,
  request,
}) => {
  await control(request, "reset");
  await setup(context, true);
  await open(page);
  await fill(page);
  const title = await pick(page, "preview-title").textContent();
  const body = await pick(page, "preview-body").textContent();
  expect(body).toContain((await draft(page)).submissionId);
  await send(page);
  await expectReceipt(page);
  const issues = await (await request.get(api + "/__e2e/issues")).json();
  expect(issues).toHaveLength(1);
  expect(issues[0].title).toBe(title);
  expect(issues[0].body).toBe(body);
});
test("T9 同意とTurnstile両方が必要", async ({ page, context }) => {
  await setup(context);
  await open(page);
  await fill(page);
  await expect(pick(page, "submit")).toBeDisabled();
  await pick(page, "consent").check();
  await expect(pick(page, "submit")).toBeDisabled();
  await pick(page, "consent").uncheck();
  await page.getByRole("button", { name: "Mock verification" }).click();
  await expect(pick(page, "submit")).toBeDisabled();
  await pick(page, "consent").check();
  await expect(pick(page, "submit")).toBeEnabled();
  expect(await page.evaluate("verification.options.action")).toBe("report");
});
test("T9 入力したマークアップは実行されない", async ({ page, context }) => {
  const literal = '<img src=x onerror="window.ran=1">';
  await setup(context);
  await routeApi(page, "/preview", (route) =>
    route.fulfill({
      json: { ...formatted, title: literal, body: literal },
      headers: corsHeaders,
    }),
  );
  const unexpected: string[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/report/x")) unexpected.push(r.url());
  });
  await open(page);
  await fill(page, literal);
  await expect(pick(page, "preview-title")).toHaveText(literal);
  await expect(pick(page, "preview-body")).toHaveText(literal);
  await pick(page, "back").click();
  await expect(page.locator(".report-answer").nth(2)).toContainText(literal);
  await page.waitForTimeout(300);
  expect(unexpected).toEqual([]);
  expect(await page.evaluate("window.ran")).toBeUndefined();
  await expect(page.locator("#report-root img")).toHaveCount(0);
});
test("T9 確認と成功の画面は見出しへフォーカスする", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  await fill(page);
  await expect(
    page.getByRole("heading", { name: "送信内容の確認" }),
  ).toBeFocused();
  await send(page);
  await expect(page.getByRole("heading", { name: /#1/ })).toBeFocused();
  await expect(page.getByRole("status").filter({ hasText: "#1" })).toHaveCount(
    1,
  );
});
test("T9 文字列としてマークアップを表示", async ({ page, context }) => {
  const literal = "<img onerror> & <details>text</details>";
  await setup(context);
  await routeApi(page, "/preview", (route) =>
    route.fulfill({
      json: { ...formatted, body: literal },
      headers: corsHeaders,
    }),
  );
  await open(page);
  await fill(page, literal);
  await expect(pick(page, "preview-body")).toHaveText(literal);
  await expect(pick(page, "preview-body").locator("img,details")).toHaveCount(
    0,
  );
});
test("T9 previewエラー時の再試行とコピー", async ({ page, context }) => {
  await setup(context);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await routeApi(page, "/preview", (route) =>
    route.fulfill({
      status: 503,
      json: { outcome: "unknown" },
      headers: corsHeaders,
    }),
  );
  await open(page);
  await pick(page, "choice-mac").click();
  for (const v of ["macOS", "Example", "Observed", "Steps"]) {
    await pick(page, "answer").fill(v);
    await pick(page, "next").click();
  }
  await pick(page, "skip").click();
  await pick(page, "skip").click();
  await pick(page, "skip").click();
  await pick(page, "skip").click();
  await expect(pick(page, "retry")).toBeVisible();
  await expect(pick(page, "submit")).toHaveCount(0);
  await expect(
    page.getByText("届いたか確認できませんでした。", { exact: false }),
  ).toHaveCount(0);
  await pick(page, "copy").click();
  await expect
    .poll(() => page.evaluate("navigator.clipboard.readText()"))
    .toBe(
      config.apps[0].questions
        .map(
          (q) =>
            q.ja +
            "\n" +
            ((
              {
                platform: "Mac",
                summary: "Example",
                what: "Observed",
                steps: "Steps",
                os: "macOS",
              } as Record<string, string>
            )[q.id] ?? "（飛ばした）"),
        )
        .join("\n\n"),
    );
  await page.unroute(api + "/preview");
  await pick(page, "retry").click();
  await expect(pick(page, "preview-title")).toBeVisible();
});
test("T9 preview 45秒タイムアウト", async ({ page, context }) => {
  await setup(context);
  await page.clock.install();
  await routeApi(page, "/preview", async (route) => {
    await new Promise<void>((resolve) => {
      page.once("close", () => resolve());
    });
    await route.abort().catch(() => {});
  });
  await open(page);
  await pick(page, "choice-mac").click();
  for (const v of ["macOS", "Example", "Observed", "Steps"]) {
    await pick(page, "answer").fill(v);
    await pick(page, "next").click();
  }
  await pick(page, "skip").click();
  await pick(page, "skip").click();
  await pick(page, "skip").click();
  await pick(page, "skip").click();
  await page.clock.fastForward(45001);
  await expect(pick(page, "retry")).toBeVisible();
  await expect(pick(page, "submit")).toHaveCount(0);
  await expect(
    page.getByText("届いたか確認できませんでした。", { exact: false }),
  ).toHaveCount(0);
});
test("T10 成功・受付番号・リンク・下書き削除", async ({ page, context }) => {
  await setup(context);
  await open(page);
  await fill(page);
  await send(page);
  await expectReceipt(page);
  await expect(
    page.getByRole("link", { name: "Issue を開く" }),
  ).toHaveAttribute("href", success.issueUrl);
  expect(await page.evaluate(`localStorage.getItem("${storage}")`)).toBeNull();
});
test("T10 許可範囲外のIssue URLを表示しない", async ({ page, context }) => {
  await setup(context);
  await mockReport(page, 201, {
    ...success,
    issueUrl: "https://example.invalid/issue",
  });
  await open(page);
  await fill(page);
  await send(page);
  await expectReceipt(page);
  await expect(page.getByRole("link", { name: "Issue を開く" })).toHaveCount(0);
});
for (const [name, status, body, expected] of [
  [
    "400",
    400,
    { outcome: "not_created", reason: "invalid_field", field: "summary" },
    "入力を確認",
  ],
  ["403", 403, { outcome: "not_created", reason: "forbidden" }, "判定に失敗"],
  [
    "409",
    409,
    { outcome: "not_created", reason: "preview_changed" },
    "確認した内容",
  ],
  [
    "429 IP",
    429,
    { outcome: "not_created", reason: "ip_limit", retryAfterSeconds: 60 },
    "あと 1 分",
  ],
  [
    "429 日上限",
    429,
    { outcome: "not_created", reason: "daily_limit" },
    "午前9時",
  ],
  [
    "502",
    502,
    { outcome: "unknown", reason: "github_create" },
    "送信できません",
  ],
  [
    "503",
    503,
    { outcome: "unknown", reason: "ledger_service" },
    "送信できません",
  ],
  ["504", 504, { outcome: "unknown", reason: "github_create" }, "届いたか確認"],
] as const) {
  test(
    "T10 " + name + " 下書き保持・判定やり直し・再送成功",
    async ({ page, context }) => {
      await setup(context);
      await mockReport(page, status, body);
      await open(page);
      await fill(page);
      const before = await draft(page);
      await send(page);
      await expect(page.getByText(expected, { exact: false })).toBeVisible();
      expect((await draft(page)).submissionId).toBe(before.submissionId);
      expect((await draft(page)).answers).toEqual(before.answers);
      if (status !== 400) await expect(pick(page, "submit")).toBeDisabled();
      if (status !== 400 && status !== 409)
        expect(
          await page.evaluate<number>("verification.resets"),
        ).toBeGreaterThan(0);
      if (status === 400) await pick(page, "return-preview").click();
      await page.unroute(api + "/reports");
      await send(page);
      await expectReceipt(page);
    },
  );
}
for (const type of ["通信断", "CORSなし基盤1027", "画面45秒タイムアウト"]) {
  test("T10 " + type + " 結果不明・再送成功", async ({ page, context }) => {
    await setup(context);
    if (type === "画面45秒タイムアウト") await page.clock.install();
    await routeApi(page, "/reports", async (route) => {
      if (type === "通信断") await route.abort("connectionrefused");
      else if (type === "CORSなし基盤1027")
        await route.fulfill({ status: 503, body: "1027" });
      else {
        await new Promise<void>((resolve) =>
          page.once("close", () => resolve()),
        );
        await route.abort().catch(() => {});
      }
    });
    await open(page);
    await fill(page);
    await send(page);
    if (type === "画面45秒タイムアウト") await page.clock.fastForward(45001);
    await expectLocked(page);
    expect(await page.evaluate<number>("verification.resets")).toBeGreaterThan(
      0,
    );
    await page.unroute(api + "/reports");
    await send(page);
    await expectReceipt(page);
  });
}
test("T10 Turnstile 期限切れ・エラーで更新", async ({ page, context }) => {
  await setup(context);
  await page.clock.install();
  await open(page);
  await fill(page);
  await verify(page);
  const resets = () => page.evaluate<number>("verification.resets");
  const fail = () => page.evaluate("verification.options['error-callback']()");
  const failed = page.getByText("判定に失敗しました。やり直します。");
  await page.evaluate("verification.options['expired-callback']()");
  await expect(pick(page, "submit")).toBeDisabled();
  expect(await resets()).toBe(1);
  // Failures while waiting do not push the retry back.
  await page.clock.pauseAt(Date.now() + 60_000);
  await fail();
  await expect(failed).toBeVisible();
  await page.clock.runFor(3000);
  await fail();
  await page.clock.runFor(1999);
  expect(await resets()).toBe(1);
  await expect(failed).toBeVisible();
  await page.clock.runFor(1);
  expect(await resets()).toBe(2);
  await expect(failed).toHaveCount(0);
  await fail();
  await expect(failed).toBeVisible();
  await page.clock.runFor(2000);
  await page.getByRole("button", { name: "Mock verification" }).click();
  await expect(failed).toHaveCount(0);
  await expect(pick(page, "submit")).toBeEnabled();
  // The retry that was waiting must not discard the successful answer.
  await page.clock.runFor(10000);
  await expect(pick(page, "submit")).toBeEnabled();
  expect(await resets()).toBe(2);
});
test("T8 OSのバージョンは環境のすぐあとに聞く", async ({ page, context }) => {
  await setup(context);
  await open(page);
  await pick(page, "choice-mac").click();
  await expect(page.locator("#question-label")).toHaveText(
    "そのバージョン（例：macOS 27.2、iOS 27.1。ブラウザ版は OS とブラウザの名前も）",
  );
  await expect(pick(page, "skip")).toHaveCount(0);
  await pick(page, "en").click();
  await expect(page.locator("#question-label")).toHaveText(
    "Its version (e.g. macOS 27.2, iOS 27.1; for web, include the OS and browser names)",
  );
});
test("T10 unknown後の再読み込みでも編集不可", async ({ page, context }) => {
  await setup(context);
  await mockReport(page, 504, { outcome: "unknown" });
  await open(page);
  await fill(page);
  await send(page);
  await expectLocked(page);
  await page.reload();
  await expectLocked(page);
});
for (const [name, status, body, expected] of [
  ["not_created", 400, { outcome: "not_created" }, "1分"],
  ["in_progress", 409, { outcome: "in_progress" }, "1分"],
  [
    "429 unknown",
    429,
    { outcome: "unknown", reason: "daily_limit" },
    "午前9時",
  ],
] as const) {
  test(
    "T10 結果不明中 " + name + " を受けても編集不可",
    async ({ page, context }) => {
      await setup(context);
      await mockReport(page, 504, { outcome: "unknown" });
      await open(page);
      await fill(page);
      await send(page);
      await expectLocked(page);
      await page.unroute(api + "/reports");
      await mockReport(page, status, body);
      await send(page);
      await expectLocked(page);
      await expect(page.getByText(expected, { exact: false })).toBeVisible();
    },
  );
}
test("T10 未送信503 unknown 後は編集可", async ({ page, context }) => {
  await setup(context);
  await mockReport(page, 503, { outcome: "unknown" });
  await open(page);
  await fill(page);
  await send(page);
  expect((await draft(page)).state).toBe("unsent");
  await expect(pick(page, "back")).toBeVisible();
});
test("T10 未送信400の後再読み込みでも編集可", async ({ page, context }) => {
  await setup(context);
  await mockReport(page, 400, { outcome: "not_created", field: "summary" });
  await open(page);
  await fill(page);
  await send(page);
  await expect(pick(page, "answer")).toBeVisible();
  await page.reload();
  await expect(pick(page, "back")).toBeVisible();
});
test("T10 実Worker unknown後60秒経過の照合でIssue1件", async ({
  page,
  context,
  request,
}) => {
  await control(request, "reset");
  await control(request, "fail-after-create");
  await setup(context, true);
  await open(page);
  await fill(page);
  await send(page);
  await expectLocked(page);
  await control(request, "advance", { ms: 61000 });
  await send(page);
  await expectReceipt(page);
  expect(await (await request.get(api + "/__e2e/issues")).json()).toHaveLength(
    1,
  );
});
test("T10 新しい報告として送ると新ID", async ({ page, context }) => {
  await setup(context);
  await mockReport(page, 504, { outcome: "unknown" });
  await open(page);
  await fill(page);
  const before = await draft(page);
  await send(page);
  await expectLocked(page);
  await pick(page, "new-report").click();
  expect((await draft(page)).submissionId).not.toBe(before.submissionId);
  expect((await draft(page)).answers).toEqual(before.answers);
});
test("T10 実Worker 新しい報告として送ると別のIssueができる", async ({
  page,
  context,
  request,
}) => {
  await control(request, "reset");
  await control(request, "fail-after-create");
  await setup(context, true);
  await open(page);
  await fill(page);
  const before = await draft(page);
  await send(page);
  await expectLocked(page);
  await pick(page, "new-report").click();
  const after = await draft(page);
  expect(after.submissionId).not.toBe(before.submissionId);
  await pick(page, "return-preview").click();
  await expect(pick(page, "preview-body")).toContainText(after.submissionId);
  await control(request, "advance", { ms: 61000 });
  await send(page);
  await expect(page.getByRole("heading", { name: /#2/ })).toBeVisible();
  const issues = (await (await request.get(api + "/__e2e/issues")).json()) as {
    body: string;
  }[];
  expect(issues).toHaveLength(2);
  expect(issues[0].body).toContain(before.submissionId);
  expect(issues[1].body).toContain(after.submissionId);
});
test("T10 in_progress表示", async ({ page, context }) => {
  await setup(context);
  await mockReport(page, 409, { outcome: "in_progress" });
  await open(page);
  await fill(page);
  await send(page);
  await expectLocked(page);
  const text = await page.getByRole("alert").first().textContent();
  expect(text?.match(/1分/g)).toHaveLength(1);
  expect(text).toContain("処理中です。1分後にもう一度送ってください。");
  expect(text).toContain("ごくまれに2件");
});
test("T10 unknown_exhausted表示・再読込保持", async ({ page, context }) => {
  await setup(context);
  await mockReport(page, 504, { outcome: "unknown" });
  await open(page);
  await fill(page);
  await send(page);
  await expectLocked(page);
  await page.unroute(api + "/reports");
  await mockReport(page, 409, { outcome: "unknown_exhausted" });
  await send(page);
  await expect(
    page.getByText("自動では確かめられませんでした", { exact: false }),
  ).toBeVisible();
  await expect(pick(page, "submit")).toHaveCount(0);
  await page.reload();
  await expectLocked(page);
  expect((await draft(page)).state).toBe("exhausted");
});
test("T10 existing 内容変更", async ({ page, context }) => {
  await setup(context);
  await mockReport(page, 200, {
    ...success,
    outcome: "existing",
    contentChanged: true,
  });
  await open(page);
  await fill(page);
  await send(page);
  await expectReceipt(page);
  await expect(page.getByText("前の内容で届いています。")).toBeVisible();
});
test("T10 30日超過で新しいID・注意表示", async ({ page, context }) => {
  await setup(context);
  await open(page);
  await fill(page);
  const before = await draft(page);
  await page.evaluate(
    `const d = JSON.parse(localStorage.getItem("${storage}")); d.idAt -= 31*86400000; localStorage.setItem("${storage}",JSON.stringify(d));`,
  );
  await page.reload();
  await send(page);
  await expect(page.getByText("30日", { exact: false })).toBeVisible();
  expect((await draft(page)).submissionId).not.toBe(before.submissionId);
  await page.reload();
  await expect(page.getByText("30日", { exact: false })).toBeVisible();
  await send(page);
  await expectReceipt(page);
  await expect(page.getByText("30日", { exact: false })).toHaveCount(0);
});
for (const state of ["not_created", "unknown", "unknown_exhausted"]) {
  test("T10 " + state + " 本文コピー完全一致", async ({ page, context }) => {
    await setup(context);
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await open(page);
    await fill(page);
    const exact =
      (await pick(page, "preview-title").textContent()) +
      "\n\n" +
      (await pick(page, "preview-body").textContent());
    await mockReport(
      page,
      state === "not_created" ? 403 : state === "unknown" ? 504 : 409,
      { outcome: state },
    );
    await send(page);
    await pick(page, "copy").click();
    await expect
      .poll(() => page.evaluate("navigator.clipboard.readText()"))
      .toBe(exact);
  });
}
test("T10 二度押しで送信一回", async ({ page, context }) => {
  await setup(context);
  let calls = 0;
  await routeApi(page, "/reports", async (route) => {
    calls++;
    await route.fulfill({
      status: 201,
      json: success,
      headers: corsHeaders,
    });
  });
  await open(page);
  await fill(page);
  await verify(page);
  await pick(page, "submit").evaluate((n) => {
    (n as unknown as { click(): void }).click();
    (n as unknown as { click(): void }).click();
  });
  await expectReceipt(page);
  expect(calls).toBe(1);
});
test("T10 送信中に閉じて開き直すと結果不明", async ({ page, context }) => {
  await setup(context);
  await routeApi(page, "/reports", async (route) => {
    await new Promise<void>((resolve) => page.once("close", () => resolve()));
    await route.abort().catch(() => {});
  });
  await open(page);
  await fill(page);
  await send(page);
  await expect.poll(async () => (await draft(page)).sending).toBe(true);
  await page.close();
  const reopened = await context.newPage();
  await open(reopened);
  await expectLocked(reopened);
  expect((await draft(reopened)).sending).toBe(false);
});
test("T10 apps失敗と既定Issues", async ({ page, context }) => {
  await setup(context);
  await routeApi(page, "/apps", (route) => route.abort());
  await page.goto("/report/");
  await expect(
    page.getByText("受付画面を使えません。", { exact: false }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "Issues 一覧" })).toHaveAttribute(
    "href",
    "https://github.com/oud0n/laploupe/issues",
  );
});

test("T10 Chrome再起動後も結果不明を保持", async () => {
  const dir = await mkdtemp(join(tmpdir(), "report-e2e-"));
  let browserContext: BrowserContext | undefined;
  try {
    browserContext = await chromium.launchPersistentContext(dir, {
      channel: "chrome",
      locale: "ja-JP",
      baseURL: "http://127.0.0.1:8765",
    });
    await setup(browserContext);
    const first = browserContext.pages()[0];
    await mockReport(first, 504, { outcome: "unknown" });
    await open(first);
    await fill(first);
    await send(first);
    await expectLocked(first);
    const before = await draft(first);
    await browserContext.close();
    browserContext = await chromium.launchPersistentContext(dir, {
      channel: "chrome",
      locale: "ja-JP",
      baseURL: "http://127.0.0.1:8765",
    });
    await setup(browserContext);
    const second = browserContext.pages()[0];
    await open(second);
    await expectLocked(second);
    expect(await draft(second)).toEqual(before);
  } finally {
    await browserContext?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("T8 任意を含む全質問に入力", async ({ page, context }) => {
  await setup(context);
  await open(page);
  await pick(page, "choice-mac").click();
  for (const value of [
    "macOS",
    "Summary",
    "Observed",
    "Steps",
    "Expected",
    "1.0",
    "Mac mini",
    "GPS",
  ]) {
    await pick(page, "answer").fill(value);
    await pick(page, "next").click();
  }
  await expect(pick(page, "preview-title")).toBeVisible();
  expect(Object.values((await draft(page)).answers)).toEqual([
    "mac",
    "macOS",
    "Summary",
    "Observed",
    "Steps",
    "Expected",
    "1.0",
    "Mac mini",
    "GPS",
  ]);
});
test("T8 必須空白とUnicodeコードポイント上限", async ({ page, context }) => {
  await setup(context);
  await open(page);
  await pick(page, "choice-mac").click();
  await pick(page, "answer").fill("  ");
  await pick(page, "next").click();
  await expect(pick(page, "answer-error")).not.toHaveText("");
  await pick(page, "answer").fill("😀".repeat(81));
  await pick(page, "next").click();
  await expect(pick(page, "answer-error")).not.toHaveText("");
  await pick(page, "answer").fill(" " + "😀".repeat(80) + " ");
  await pick(page, "next").click();
  expect((await draft(page)).answers.os).toBe("😀".repeat(80));
});
test("T10 Turnstileの読み込み失敗は間隔をあけて自動でやり直す", async ({
  page,
  context,
}) => {
  await setup(context);
  let loads = 0;
  await page.route("https://challenges.cloudflare.com/**", async (route) => {
    if (++loads === 1) await route.abort();
    else await route.fallback();
  });
  await open(page);
  await fill(page);
  await expect(
    page.getByText("自動でやり直します", { exact: false }),
  ).toBeVisible();
  await page.waitForTimeout(1500);
  expect(loads).toBe(1);
  await expect(
    page.getByRole("button", { name: "Mock verification" }),
  ).toBeVisible({ timeout: 10000 });
  expect(loads).toBe(2);
  await verify(page);
});
test("T10 Turnstile読み込み不可の案内", async ({ page, context }) => {
  await setup(context);
  await page.route("https://challenges.cloudflare.com/**", (route) =>
    route.abort(),
  );
  await open(page);
  await fill(page);
  await expect(
    page.getByText("判定を読み込めません。", { exact: false }),
  ).toBeVisible();
  await expect(pick(page, "submit")).toBeDisabled();
});
test("T10 429 unknownの再開案内は再読み込み後も保持", async ({
  page,
  context,
}) => {
  await setup(context);
  await mockReport(page, 429, { outcome: "unknown", reason: "daily_limit" });
  await open(page);
  await fill(page);
  await send(page);
  await expectLocked(page);
  await page.reload();
  await expectLocked(page);
  await expect(page.getByText("午前9時", { exact: false })).toBeVisible();
  await expect(page.getByText("ごくまれに2件", { exact: false })).toBeVisible();
});

test("T9 注意の英語", async ({ page, context }) => {
  await setup(context);
  await open(page);
  await pick(page, "en").click();
  const notice = page.locator(".report-notice");
  await expect(notice.getByText("Before you send")).toBeVisible();
  await expect(notice.locator("li")).toHaveCount(4);
  for (const text of [
    "anyone can see it (GitHub)",
    "names, email addresses, home addresses",
    "Your IP address is collected to prevent bots. It is not published.",
    "Clear draft",
  ])
    await expect(notice.locator("li").filter({ hasText: text })).toBeVisible();
  const more = notice.getByText("(Cloudflare)", { exact: false });
  await expect(more).toBeHidden();
  await notice.locator("summary").focus();
  await page.keyboard.press("Enter");
  await expect(more).toBeVisible();
  await expect(notice.locator("a")).toHaveCount(2);
  for (const item of await notice.locator("a").all())
    await expect(item).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(more).toBeHidden();
});
test("T9 previewの429は待ち時間を出す", async ({ page, context }) => {
  await setup(context);
  await routeApi(page, "/preview", (route) =>
    route.fulfill({
      status: 429,
      json: {
        outcome: "not_created",
        reason: "ip_limit",
        retryAfterSeconds: 61,
      },
      headers: corsHeaders,
    }),
  );
  await open(page);
  await fillAnswers(page);
  await expect(page.getByText("あと 2 分", { exact: false })).toBeVisible();
  await expect(page.getByText("届いたか", { exact: false })).toHaveCount(0);
  await page.unroute(api + "/preview");
  await pick(page, "retry").click();
  await expect(pick(page, "preview-title")).toBeVisible();
});
test("T8 入力途中の文字が再読み込みと言語の切り替えで残る", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  await pick(page, "choice-mac").click();
  const long = "x".repeat(5000);
  await pick(page, "answer").fill(long);
  await page.reload();
  await expect(pick(page, "answer")).toHaveValue(long);
  await pick(page, "answer").fill("half written");
  await page.reload();
  await expect(pick(page, "answer")).toHaveValue("half written");
  await pick(page, "en").click();
  await expect(pick(page, "answer")).toHaveValue("half written");
  await pick(page, "next").click();
  const saved = await page.evaluate<{
    pending: object;
    answers: Record<string, string>;
  }>(`JSON.parse(localStorage.getItem("${storage}"))`);
  expect(saved.pending).toEqual({});
  expect(saved.answers.os).toBe("half written");
});
test("T8 直している途中の再読み込みでその質問に戻る", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  await fill(page);
  await pick(page, "back").click();
  await pick(page, "edit-what").click();
  await pick(page, "answer").fill("rewriting");
  await page.reload();
  await expect(pick(page, "answer")).toHaveValue("rewriting");
  await expect(pick(page, "return-preview")).toBeVisible();
  expect((await draft(page)).answers.what).toBe("Observed");
  // Leaving it unfinished must not slip past the preview.
  await pick(page, "edit-steps").click();
  await pick(page, "return-preview").click();
  await expect(pick(page, "answer")).toHaveValue("rewriting");
  await pick(page, "return-preview").click();
  await expect(pick(page, "preview-title")).toBeVisible();
  expect((await draft(page)).answers.what).toBe("rewriting");
});
test("T8 入力欄の字数を出し上限を超えると減らす字数を出す", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  await pick(page, "choice-mac").click();
  const count = pick(page, "answer-count");
  const answer = pick(page, "answer");
  await expect(count).toHaveText("いま 0字／80字まで");
  await expect(answer).toHaveAttribute("aria-describedby", "answer-count");
  expect(
    await count.evaluate((node) =>
      node.closest("[aria-live], [role=log], [role=alert], [role=status]"),
    ),
  ).toBeNull();
  // Text the form treats as empty counts as nothing.
  await answer.fill("\u200b".repeat(100));
  await expect(count).toHaveText("いま 0字／80字まで");
  // Counted like the limit: code points, without the surrounding spaces.
  await answer.fill(" " + "😀".repeat(80) + " ");
  await expect(count).toHaveText("いま 80字／80字まで");
  await expect(count).not.toHaveClass(/report-error/);
  await expect(answer).toHaveAttribute("aria-invalid", "false");
  await answer.fill("😀".repeat(83));
  await expect(count).toHaveText(
    "いま 83字／80字まで。あと3字減らしてください。",
  );
  await expect(count).toHaveClass(/report-error/);
  await expect(answer).toHaveAttribute("aria-invalid", "true");
  await page.reload();
  await expect(count).toHaveText(
    "いま 83字／80字まで。あと3字減らしてください。",
  );
  await pick(page, "en").click();
  await expect(count).toHaveText("83 / 80 characters. Remove 3 to continue.");
  await answer.fill("macOS");
  await expect(count).toHaveText("5 / 80 characters");
  await expect(count).not.toHaveClass(/report-error/);
  await expect(answer).toHaveAttribute("aria-invalid", "false");
  await pick(page, "ja").click();
  await pick(page, "next").click();
  await answer.fill("Summary");
  await pick(page, "next").click();
  await answer.fill("x".repeat(2000));
  await expect(count).toHaveText("いま 2,000字／2,000字まで");
  await answer.fill("x".repeat(3234));
  await expect(count).toHaveText(
    "いま 3,234字／2,000字まで。あと1,234字減らしてください。",
  );
  await pick(page, "next").click();
  await expect(pick(page, "answer-error")).not.toHaveText("");
  await pick(page, "edit-summary").click();
  await expect(count).toHaveText("いま 7字／80字まで");
  await pick(page, "edit-platform").click();
  await expect(count).toHaveCount(0);
});
test("T8 見えない文字だけの必須では進めない", async ({ page, context }) => {
  await setup(context);
  await open(page);
  await pick(page, "choice-mac").click();
  await pick(page, "answer").fill("\u200b\u2060");
  await pick(page, "next").click();
  await expect(pick(page, "answer-error")).not.toHaveText("");
});
test("T10 結果不明の間の409は待っても送れないと案内する", async ({
  page,
  context,
}) => {
  await setup(context);
  await mockReport(page, 504, { outcome: "unknown" });
  await open(page);
  await fill(page);
  await send(page);
  await expectLocked(page);
  await page.unroute(api + "/reports");
  await mockReport(page, 409, {
    outcome: "not_created",
    reason: "preview_changed",
  });
  await send(page);
  const check = async () => {
    await expect(
      page.getByText("待っても送れません", { exact: false }),
    ).toBeVisible();
    await expect(page.getByText("1分待って", { exact: false })).toHaveCount(0);
    await expect(pick(page, "submit")).toHaveCount(0);
    await expect(pick(page, "new-report")).toBeVisible();
    await expect(pick(page, "copy")).toBeVisible();
    expect((await draft(page)).state).toBe("unknown");
  };
  await check();
  await page.reload();
  await check();
});
test("T6 wrangler devで実際のalarmにより記録が消える", async ({ request }) => {
  const keys = async () =>
    (await (await request.get(api + "/__e2e/keys")).json()) as {
      ledger: string[];
      preview: string[];
    };
  const post = async (id: string) => {
    const base = {
      appId: "laploupe",
      submissionId: id,
      answers: {
        platform: "mac",
        summary: "Alarm",
        what: "What",
        steps: "Steps",
        os: "macOS",
      },
    };
    const preview = (await (
      await request.post(api + "/preview", { data: base })
    ).json()) as { hash: string };
    const sent = await request.post(api + "/reports", {
      data: {
        ...base,
        consent: true,
        honeypot: "",
        startedAt: 0,
        turnstileToken: "mock-token",
        hash: preview.hash,
      },
    });
    expect(sent.status()).toBe(201);
  };
  const hour = 3600000;
  await control(request, "reset");
  // The reset clock runs 5 seconds ahead; records expire about 2 seconds from now.
  await control(request, "advance", { ms: -hour - 3000 });
  await post("B".repeat(22));
  const before = await keys();
  expect(before.ledger.some((k) => k.startsWith("ip:"))).toBe(true);
  expect(before.preview).toEqual(["times"]);
  await expect
    .poll(
      async () => {
        const now = await keys();
        return (
          now.ledger.some((k) => k.startsWith("ip:")) || now.preview.length > 0
        );
      },
      { timeout: 15000 },
    )
    .toBe(false);
  expect((await keys()).ledger).toContain("report:" + "B".repeat(22));
  await control(request, "reset");
  await control(request, "advance", { ms: -30 * 24 * hour - 3000 });
  await post("C".repeat(22));
  await expect
    .poll(async () => (await keys()).ledger, { timeout: 15000 })
    .toEqual([]);
});

const otherTab = (page: Page) =>
  page.getByRole("heading", { name: "別のタブで開いています" });
const stored = (page: Page) =>
  page.evaluate<string | null>(`localStorage.getItem("${storage}")`);
async function expectOtherTab(page: Page) {
  await expect(otherTab(page)).toBeVisible();
  await expect(otherTab(page)).toBeFocused();
  await expect(pick(page, "reopen")).toBeVisible();
  for (const id of ["answer", "clear", "submit", "choice-mac", "new-report"])
    await expect(pick(page, id)).toHaveCount(0);
}
async function typeSummary(page: Page, text: string) {
  await pick(page, "choice-mac").click();
  await pick(page, "answer").fill(text);
}

test("T8 あとから開いたタブは入力できず先のタブを閉じると続けられる", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  await typeSummary(page, "first tab");
  const before = await stored(page);
  const second = await context.newPage();
  await second.goto("/report/");
  await expectOtherTab(second);
  await second.getByRole("button", { name: "English" }).click();
  await expect(
    second.getByRole("heading", { name: "Already open in another tab" }),
  ).toBeVisible();
  expect(await stored(second)).toBe(before);
  await second.locator("#reopen").click();
  await expectOtherTab(second);
  // The first tab keeps working, including after its own reload.
  await page.reload();
  await expect(pick(page, "answer")).toHaveValue("first tab");
  await pick(page, "answer").fill("first tab, edited");
  await page.close();
  await second.locator("#reopen").focus();
  await second.keyboard.press("Enter");
  await expect(pick(second, "answer")).toHaveValue("first tab, edited");
});
test("T8 画面を離れて戻るとほかのタブの下書きを上書きしない", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  await typeSummary(page, "first tab");
  const history = (type: string) =>
    page.evaluate(
      `window.dispatchEvent(new PageTransitionEvent("${type}", { persisted: true }))`,
    );
  await history("pagehide");
  const second = await context.newPage();
  await open(second);
  await expect(pick(second, "answer")).toHaveValue("first tab");
  await pick(second, "answer").fill("second tab");
  await pick(page, "answer").fill("late write");
  await pick(page, "clear").click();
  expect(await stored(second)).toContain("second tab");
  await history("pageshow");
  await expectOtherTab(page);
  expect(await stored(second)).toContain("second tab");
});
for (const [name, init] of [
  [
    "無い",
    'Object.defineProperty(Navigator.prototype, "locks", { get: () => undefined });',
  ],
  [
    "断られる",
    'LockManager.prototype.request = () => Promise.reject(new DOMException("denied", "SecurityError"));',
  ],
])
  test(
    "T8 Web Locks が" + name + "ときは今までどおり使える",
    async ({ page, context }) => {
      await context.addInitScript(init);
      await setup(context);
      await open(page);
      const second = await context.newPage();
      await open(second);
      await fill(second);
      await send(second);
      await expectReceipt(second);
    },
  );
test("T10 送信中に別のタブを開いても受付番号が出て残る", async ({
  page,
  context,
}) => {
  await setup(context);
  let respond = () => {};
  const held = new Promise<void>((resolve) => {
    respond = resolve;
  });
  await routeApi(page, "/reports", async (route) => {
    await held;
    await route.fulfill({ status: 201, json: success, headers: corsHeaders });
  });
  await open(page);
  await fill(page);
  await send(page);
  await expect.poll(async () => (await draft(page)).sending).toBe(true);
  const during = await stored(page);
  const second = await context.newPage();
  await second.goto("/report/");
  await expectOtherTab(second);
  expect(await stored(second)).toBe(during);
  respond();
  await expectReceipt(page);
  expect(await stored(page)).toBeNull();
  // Nothing is left to protect, so the other tab can start its own report.
  await second.locator("#reopen").click();
  await typeSummary(second, "second tab");
  const other = await stored(second);
  await expectReceipt(page);
  await pick(page, "new-report").click();
  await expectOtherTab(page);
  expect(await stored(page)).toBe(other);
});
test("T10 成功のあとの新しい報告は別のタブの下書きを消さない", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  await fill(page);
  await send(page);
  await expectReceipt(page);
  await page.evaluate(
    `for (const type of ["pagehide", "pageshow"]) window.dispatchEvent(new PageTransitionEvent(type, { persisted: true }))`,
  );
  await expectReceipt(page);
  const second = await context.newPage();
  await open(second);
  await typeSummary(second, "second tab");
  await second.close();
  await pick(page, "new-report").click();
  await expect(pick(page, "answer")).toHaveValue("second tab");
  await pick(page, "answer").fill("saved again");
  expect(await stored(page)).toContain("saved again");
});
test("T10 成功のあとに開いた別のタブの下書きへ同意を引き継がない", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  await fill(page);
  await send(page);
  await expectReceipt(page);
  const second = await context.newPage();
  await mockReport(second, 504, { outcome: "unknown" });
  await open(second);
  await fill(second);
  await send(second);
  await expectLocked(second);
  await second.close();
  await pick(page, "new-report").click();
  await expectLocked(page);
  await expect(pick(page, "consent")).not.toBeChecked();
  await page.getByRole("button", { name: "Mock verification" }).click();
  await expect(pick(page, "submit")).toBeDisabled();
});
test("T10 成功のあと下書きを消せないときは空で上書きする", async ({
  page,
  context,
}) => {
  await context.addInitScript(failRemove);
  await setup(context);
  await open(page);
  await fill(page);
  const before = (await draft(page)).submissionId;
  await send(page);
  await expectReceipt(page);
  expect(await stored(page)).toBe("");
  await expect(
    page.getByText("下書きを消せませんでした", { exact: false }),
  ).toHaveCount(0);
  const second = await context.newPage();
  await open(second);
  await expect(pick(second, "choice-mac")).toBeVisible();
  expect((await draft(second)).submissionId).not.toBe(before);
});
test("T10 消去も上書きもできないときは開き直すと結果不明になり同じIDで送る", async ({
  page,
  context,
}) => {
  await context.addInitScript(keepStorage);
  await setup(context);
  const ids: string[] = [];
  await routeApi(page, "/reports", async (route) => {
    const body = route.request().postDataJSON() as { submissionId: string };
    ids.push(body.submissionId);
    await route.fulfill({
      status: ids.length === 1 ? 201 : 200,
      json: { ...success, outcome: ids.length === 1 ? "created" : "existing" },
      headers: corsHeaders,
    });
  });
  await open(page);
  await fill(page);
  await send(page);
  await expectReceipt(page);
  await page.reload();
  await expectLocked(page);
  await send(page);
  await expectReceipt(page);
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
});
test("T8 鍵を待つ間に離れた画面は鍵を持たない", async ({ page, context }) => {
  await setup(context);
  await open(page);
  const second = await context.newPage();
  await second.goto("/report/", { waitUntil: "domcontentloaded" });
  await second.evaluate(
    `window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }))`,
  );
  await page.close();
  const third = await context.newPage();
  await open(third);
  await expect(pick(third, "choice-mac")).toBeVisible();
});
test("T8 鍵が離れたあとに渡されても持たない", async ({ page, context }) => {
  // The lock arrives late and ignores the cancellation.
  await context.addInitScript(
    `if (!sessionStorage.getItem("late")) {
      sessionStorage.setItem("late", "1");
      LockManager.prototype.request = (name, options, callback) =>
        new Promise((resolve) => { window.request = options; window.grant = () => { window.kept = callback(); resolve(window.kept); }; });
    }`,
  );
  await setup(context);
  await page.goto("/report/");
  const result = await page.evaluate<{
    cancelled: boolean;
    kept: boolean;
  }>(`(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    const cancelled = window.request.signal.aborted;
    window.grant();
    return { cancelled, kept: window.kept instanceof Promise };
  })()`);
  expect(result).toEqual({ cancelled: true, kept: false });
  await page.evaluate(
    `window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))`,
  );
  await expect(pick(page, "choice-mac")).toBeVisible();
});
test("T10 受付画面を使えないタブはほかのタブを止めない", async ({
  page,
  context,
}) => {
  await setup(context);
  await routeApi(page, "/apps", (route) => route.abort());
  await page.goto("/report/");
  await expect(
    page.getByText("受付画面を使えません。", { exact: false }),
  ).toBeVisible();
  const second = await context.newPage();
  await open(second);
});
test("T10 成功のあと下書きを消せなくても新しい報告は別の送信ID", async ({
  page,
  context,
}) => {
  await context.addInitScript(keepStorage);
  await setup(context);
  await open(page);
  await fill(page);
  const before = (await draft(page)).submissionId;
  await send(page);
  await expectReceipt(page);
  await pick(page, "new-report").click();
  await expect(pick(page, "choice-mac")).toBeVisible();
  const next = await draft(page);
  expect(next.submissionId).not.toBe(before);
  expect(next.answers).toEqual({});
  expect(next.state).toBe("unsent");
});
