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
import { apps, type App } from "../src/apps";
import { formatReport } from "../src/format";
import { reportHash } from "../src/hash";
import { InvalidInput } from "../src/responses";
import { validateReport, validateSubmission } from "../src/validation";
import { oldApp } from "./old-questions";

const api = "http://127.0.0.1:8787";
const site = "http://127.0.0.1:8765";
// The published screen (3b9b0f3, code as 0eb6ff7), served from REPORT_BASE_DIR.
const published = "http://127.0.0.1:8766";
const storage = "oudon-report-draft";
const issuesUrl = "https://github.com/oud0n/report-intake-test/issues";
const appConfig = (list: readonly App[]) =>
  list.map((a) => ({
    id: a.id,
    name: a.name,
    questions: a.questions,
    issuesUrl,
  }));
const config = { apps: appConfig(apps), turnstileSitekey: "mock-sitekey" };
const oldConfig = { ...config, apps: appConfig([oldApp]) };
// A fictitious app with an optional question; production has none.
const optionalApp: App = {
  ...apps[0],
  questions: [
    ...apps[0].questions,
    {
      id: "logger",
      ja: "計測器",
      en: "Logger",
      hint: { ja: "分かれば", en: "If known" },
      required: false,
      type: "line",
      maxLength: 80,
    },
  ],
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
type Sent = {
  answers: Record<string, string>;
  title: string;
  body: string;
  hash: string;
};
type Draft = {
  format: number;
  appId: string;
  submissionId: string;
  state: string;
  sending: boolean;
  stale?: boolean;
  idAt: number;
  startedAt: number;
  texts: Record<string, string>;
  sent: Sent | null;
};
const draft = (page: Page) =>
  page.evaluate<Draft>(`JSON.parse(localStorage.getItem("${storage}"))`);
const pick = (page: Page, id: string) => page.locator("#" + id);
const input = (page: Page, id: string) => page.locator("#field-" + id);
const radio = (page: Page, value: string, question = "platform") =>
  page.locator(`#choice-${question}-${value}`);
const fieldError = (page: Page, id: string) => page.locator("#error-" + id);
const count = (page: Page, id: string) => page.locator("#count-" + id);

const corsHeaders = {
  "Access-Control-Allow-Origin": site,
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};
function corsFor(route: Route) {
  const origin = route.request().headers().origin;
  return {
    ...corsHeaders,
    "Access-Control-Allow-Origin": origin === published ? published : site,
  };
}
async function routeApi(
  page: Page,
  path: string,
  handler: (route: Route) => void | Promise<void>,
) {
  await page.route(api + path, async (route) => {
    if (route.request().method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: corsFor(route) });
      return;
    }
    await handler(route);
  });
}

async function setup(
  context: BrowserContext,
  real = false,
  appList?: readonly App[],
) {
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
      await route.fulfill({ status: 204, headers: corsFor(route) });
      return;
    }
    // The published screen sees the questions it was built for.
    const fromPublished = route.request().headers().origin === published;
    const data =
      url.pathname === "/apps"
        ? fromPublished
          ? oldConfig
          : { ...config, apps: appConfig(appList ?? apps) }
        : url.pathname === "/preview"
          ? formatted
          : success;
    await route.fulfill({
      json: data,
      status: url.pathname === "/reports" ? 201 : 200,
      headers: corsFor(route),
    });
  });
}
// Emulates the worker with another question set, using the worker's own code.
async function emulate(
  path: string,
  body: unknown,
  app: App,
): Promise<{ status: number; json: object }> {
  try {
    if (path === "/apps")
      return { status: 200, json: { ...config, apps: appConfig([app]) } };
    const report =
      path === "/preview"
        ? validateReport(body, [app])
        : validateSubmission(body, [app]);
    const result = formatReport(report);
    const hash = await reportHash(report.app.id, result);
    if (path === "/preview") return { status: 200, json: { ...result, hash } };
    if ("hash" in report && report.hash !== hash)
      return {
        status: 409,
        json: { outcome: "not_created", reason: "preview_changed" },
      };
    return { status: 201, json: success };
  } catch (error) {
    if (error instanceof InvalidInput)
      return { status: error.result.status, json: error.result.body };
    throw error;
  }
}
async function routeEmulated(page: Page, path: string, app: App) {
  await routeApi(page, path, async (route) => {
    const result = await emulate(
      path,
      route.request().postDataJSON() as unknown,
      app,
    );
    await route.fulfill({
      status: result.status,
      json: result.json,
      headers: corsFor(route),
    });
  });
}
function recordPreviews(page: Page) {
  const bodies: { submissionId: string; answers: Record<string, string> }[] =
    [];
  page.on("request", (r) => {
    if (r.url() === api + "/preview" && r.method() === "POST")
      bodies.push(r.postDataJSON() as (typeof bodies)[number]);
  });
  return bodies;
}
async function open(page: Page) {
  await page.goto("/report/");
  await expect(pick(page, "clear")).toBeVisible();
}
// Puts a raw value in an origin's storage before its report screen runs.
async function seed(page: Page, origin: string, value: string) {
  await page.goto(origin + "/robots.txt");
  await page.evaluate(
    ([key, raw]) => localStorage.setItem(key, raw),
    [storage, value],
  );
}
async function fillForm(
  page: Page,
  summary = "Example",
  { platform = "mac", version = "macOS 27.2", what = "Observed" } = {},
) {
  await radio(page, platform).check();
  await input(page, "version").fill(version);
  await input(page, "summary").fill(summary);
  await input(page, "what").fill(what);
}
async function fillAnswers(page: Page, summary = "Example") {
  await fillForm(page, summary);
  await pick(page, "review").click();
}
async function fill(page: Page, summary = "Example") {
  await fillAnswers(page, summary);
  await expect(pick(page, "preview-title")).toBeVisible();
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
      headers: corsFor(route),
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
async function expectForm(page: Page) {
  await expect(pick(page, "review")).toBeVisible();
  await expect(pick(page, "preview-title")).toHaveCount(0);
}
const listText = (values: Record<string, string>) =>
  apps[0].questions
    .map((q) => q.ja + "\n" + (values[q.id] ?? "（なし）"))
    .join("\n\n");

test("T8 4項目が一度に見え案内は日英・platformに案内なし・空の段落や行き先の無い説明が無い", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  const check = async (lang: "ja" | "en") => {
    for (const q of apps[0].questions) {
      const box = pick(page, "box-" + q.id);
      await expect(box).toBeVisible();
      await expect(
        box.locator(q.type === "choice" ? "legend" : "label").first(),
      ).toHaveText(q[lang]);
      if (q.hint)
        await expect(pick(page, "hint-" + q.id)).toHaveText(q.hint[lang]);
      else await expect(box.locator(".report-hint")).toHaveCount(0);
    }
    await expect(page.locator(".report-optional")).toHaveCount(0);
    await expect(page.locator("[role=log]")).toHaveCount(0);
    for (const value of ["mac", "windows", "iphone", "ipad", "browser"]) {
      await expect(radio(page, value)).toBeVisible();
      await expect(radio(page, value)).not.toBeChecked();
    }
    await expect(
      page
        .locator("#box-platform label")
        .filter({ hasText: lang === "ja" ? "ブラウザ版" : "Browser" }),
    ).toBeVisible();
    const problems = await page.evaluate(`(() => {
      const out = [];
      for (const p of document.querySelectorAll("#report-root p"))
        if (!p.textContent.trim()) out.push("empty paragraph " + p.id);
      for (const node of document.querySelectorAll("[aria-describedby]"))
        for (const id of node.getAttribute("aria-describedby").split(" "))
          if (!document.getElementById(id)) out.push("missing " + id);
      return out;
    })()`);
    expect(problems).toEqual([]);
  };
  await check("ja");
  await expect(pick(page, "box-platform")).not.toHaveAttribute(
    "aria-describedby",
  );
  await expect(input(page, "version")).toHaveAttribute(
    "aria-describedby",
    "hint-version count-version",
  );
  await expect(pick(page, "review")).toHaveText("送信内容を確認する");
  await pick(page, "en").click();
  await check("en");
});
test("T8 未選択・空・長すぎを同時に出し最初の項目へフォーカスする", async ({
  page,
  context,
}) => {
  await setup(context);
  const previews = recordPreviews(page);
  await open(page);
  await input(page, "summary").fill("x".repeat(85));
  await input(page, "what").fill("\u200b \u2060");
  await pick(page, "review").click();
  await expect(fieldError(page, "platform")).toHaveText("選んでください。");
  await expect(fieldError(page, "version")).toHaveText("入力してください。");
  await expect(fieldError(page, "what")).toHaveText("入力してください。");
  // Too long shows only the count's own sentence.
  await expect(fieldError(page, "summary")).toHaveCount(0);
  await expect(count(page, "summary")).toHaveText(
    "いま 85字／80字まで。あと5字減らしてください。",
  );
  await expect(radio(page, "mac")).toBeFocused();
  for (const value of ["mac", "browser"])
    await expect(radio(page, value)).toHaveAttribute("aria-invalid", "true");
  for (const id of ["version", "summary", "what"])
    await expect(input(page, id)).toHaveAttribute("aria-invalid", "true");
  await expect(pick(page, "box-platform")).toHaveAttribute(
    "aria-describedby",
    "error-platform",
  );
  await expect(input(page, "version")).toHaveAttribute(
    "aria-describedby",
    "hint-version count-version error-version",
  );
  await expect(page.locator("#report-root [role=alert]")).toHaveCount(0);
  expect(previews).toHaveLength(0);
  // The first item still missing takes the focus.
  await radio(page, "ipad").check();
  await pick(page, "review").click();
  await expect(input(page, "version")).toBeFocused();
  await input(page, "version").fill("1.0");
  await input(page, "what").fill("Observed");
  await pick(page, "review").click();
  await expect(input(page, "summary")).toBeFocused();
  expect(previews).toHaveLength(0);
});
test("T8 直して検査に通ると文が消え言語を替えると文も替わる", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  await pick(page, "review").click();
  await expect(fieldError(page, "version")).toHaveText("入力してください。");
  await pick(page, "en").click();
  await expect(fieldError(page, "platform")).toHaveText("Please choose one.");
  await expect(fieldError(page, "version")).toHaveText("Please fill this in.");
  // Blank text still fails, so the sentence stays.
  await input(page, "version").fill("   ");
  await expect(fieldError(page, "version")).toHaveText("Please fill this in.");
  await input(page, "version").fill("1.0");
  await expect(fieldError(page, "version")).toHaveCount(0);
  await expect(input(page, "version")).toHaveAttribute("aria-invalid", "false");
  await expect(input(page, "version")).toHaveAttribute(
    "aria-describedby",
    "hint-version count-version",
  );
  await radio(page, "windows").check();
  await expect(fieldError(page, "platform")).toHaveCount(0);
  await expect(radio(page, "windows")).toHaveAttribute("aria-invalid", "false");
  await expect(fieldError(page, "summary")).toHaveText("Please fill this in.");
  await pick(page, "ja").click();
  await expect(fieldError(page, "summary")).toHaveText("入力してください。");
  // A reload and clearing the draft drop the sentences.
  await page.reload();
  await expect(page.locator(".report-field-error")).toHaveCount(0);
  await pick(page, "review").click();
  await expect(page.locator(".report-field-error")).toHaveCount(2);
  await pick(page, "clear").click();
  await expect(page.locator(".report-field-error")).toHaveCount(0);
});
test("T8 1行の欄のEnterは送信内容を確認すると同じ", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  await input(page, "version").press("Enter");
  await expect(fieldError(page, "platform")).toBeVisible();
  await fillForm(page);
  await input(page, "summary").press("Enter");
  await expect(pick(page, "preview-title")).toBeVisible();
  await pick(page, "back").click();
  await input(page, "version").press("Enter");
  await expect(pick(page, "preview-title")).toBeVisible();
});
for (const name of ["isComposing", "keyCode 229"] as const)
  test(
    "T8 変換中のEnter（" + name + "）では確認へ進まない",
    async ({ page, context }) => {
      await setup(context);
      const previews = recordPreviews(page);
      await open(page);
      await fillForm(page);
      const composing = name === "isComposing";
      const dispatched = await page.evaluate<boolean>(`(() => {
        const event = new KeyboardEvent("keydown", {
          key: "Enter",
          isComposing: ${composing},
          bubbles: true,
          cancelable: true,
        });
        // Safari reports the conversion's Enter only through keyCode 229.
        if (!${composing})
          Object.defineProperty(event, "keyCode", { get: () => 229 });
        return document.getElementById("field-summary").dispatchEvent(event);
      })()`);
      // Not cancelled, so the conversion keeps its Enter.
      expect(dispatched).toBe(true);
      await page.waitForTimeout(300);
      await expectForm(page);
      expect(previews).toHaveLength(0);
      await expect(page.locator(".report-field-error")).toHaveCount(0);
    },
  );
test("T8 複数行の欄のEnterは改行", async ({ page, context }) => {
  await setup(context);
  const previews = recordPreviews(page);
  await open(page);
  await fillForm(page, "Example", { what: "first" });
  await input(page, "what").press("End");
  await input(page, "what").press("Enter");
  await page.keyboard.insertText("second");
  await expect(input(page, "what")).toHaveValue("first\nsecond");
  await expectForm(page);
  expect(previews).toHaveLength(0);
  expect((await draft(page)).texts.what).toBe("first\nsecond");
});
test("T8 入力欄の字数を出し上限を超えると減らす字数を出す", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  for (const [id, limit] of [
    ["version", "80"],
    ["summary", "80"],
    ["what", "2,000"],
  ])
    await expect(count(page, id)).toHaveText(`いま 0字／${limit}字まで`);
  // Choices have no count.
  await expect(pick(page, "box-platform").locator(".report-count")).toHaveCount(
    0,
  );
  for (const id of ["version", "summary", "what"])
    expect(
      await count(page, id).evaluate((node) =>
        node.closest("[aria-live], [role=log], [role=alert], [role=status]"),
      ),
    ).toBeNull();
  const version = input(page, "version");
  // Text the form treats as empty counts as nothing.
  await version.fill("\u200b".repeat(100));
  await expect(count(page, "version")).toHaveText("いま 0字／80字まで");
  // Counted like the limit: code points, without the surrounding spaces.
  await version.fill(" " + "😀".repeat(80) + " ");
  await expect(count(page, "version")).toHaveText("いま 80字／80字まで");
  await expect(count(page, "version")).not.toHaveClass(/report-error/);
  await expect(version).toHaveAttribute("aria-invalid", "false");
  await version.fill("😀".repeat(83));
  await expect(count(page, "version")).toHaveText(
    "いま 83字／80字まで。あと3字減らしてください。",
  );
  await expect(count(page, "version")).toHaveClass(/report-error/);
  await expect(version).toHaveAttribute("aria-invalid", "true");
  await input(page, "summary").fill("y".repeat(81));
  await expect(count(page, "summary")).toHaveText(
    "いま 81字／80字まで。あと1字減らしてください。",
  );
  await input(page, "what").fill("x".repeat(2000));
  await expect(count(page, "what")).toHaveText("いま 2,000字／2,000字まで");
  await input(page, "what").fill("x".repeat(3234));
  await expect(count(page, "what")).toHaveText(
    "いま 3,234字／2,000字まで。あと1,234字減らしてください。",
  );
  await page.reload();
  await expect(count(page, "version")).toHaveText(
    "いま 83字／80字まで。あと3字減らしてください。",
  );
  await expect(count(page, "what")).toHaveText(
    "いま 3,234字／2,000字まで。あと1,234字減らしてください。",
  );
  await pick(page, "en").click();
  await expect(count(page, "version")).toHaveText(
    "83 / 80 characters. Remove 3 to continue.",
  );
  await expect(count(page, "what")).toHaveText(
    "3,234 / 2,000 characters. Remove 1,234 to continue.",
  );
  await version.fill("macOS");
  await expect(count(page, "version")).toHaveText("5 / 80 characters");
  await expect(count(page, "version")).not.toHaveClass(/report-error/);
  await expect(version).toHaveAttribute("aria-invalid", "false");
  // Too long stops the review like any other problem.
  await radio(page, "mac").check();
  await pick(page, "review").click();
  await expect(input(page, "summary")).toBeFocused();
  await expect(fieldError(page, "summary")).toHaveCount(0);
});
test("T8 見えない文字だけの必須は空とみなす", async ({ page, context }) => {
  await setup(context);
  await open(page);
  await fillForm(page, "\u200b\u2060");
  await pick(page, "review").click();
  await expect(fieldError(page, "summary")).toHaveText("入力してください。");
  await expect(input(page, "summary")).toBeFocused();
});
test("T8 4項目に入力して確認へ進むと送った答えを下書きに持つ", async ({
  page,
  context,
}) => {
  await setup(context);
  const previews = recordPreviews(page);
  await open(page);
  await fillForm(page, "  Example  ", { version: " macOS 27.2 " });
  await pick(page, "review").click();
  await expect(pick(page, "preview-title")).toBeVisible();
  const answers = {
    platform: "mac",
    version: "macOS 27.2",
    summary: "Example",
    what: "Observed",
  };
  expect(previews.map((p) => p.answers)).toEqual([answers]);
  const saved = await draft(page);
  expect(saved.format).toBe(2);
  expect(saved.texts).toEqual({
    platform: "mac",
    version: " macOS 27.2 ",
    summary: "  Example  ",
    what: "Observed",
  });
  expect(saved.sent).toEqual({ answers, ...formatted });
  // The chat screen must find nothing it recognises.
  expect(Object.keys(saved)).not.toContain("answers");
  expect(Object.keys(saved)).not.toContain("pending");
});
test("T8 言語切替と英語で最後まで", async ({ page, context }) => {
  await setup(context);
  await open(page);
  await radio(page, "browser").check();
  await input(page, "summary").fill("Example");
  await pick(page, "en").click();
  await expect(page.getByText("Browser", { exact: true })).toBeVisible();
  await expect(radio(page, "browser")).toBeChecked();
  await expect(input(page, "summary")).toHaveValue("Example");
  await input(page, "version").fill("Safari 27");
  await input(page, "what").fill("Observed");
  await pick(page, "review").click();
  await expect(
    page.getByRole("heading", { name: "Review your report" }),
  ).toBeVisible();
  await expect(pick(page, "preview-title")).toBeVisible();
  expect((await draft(page)).sent?.answers.platform).toBe("browser");
});
test("T8 書いた文字が再読み込みと言語の切り替えで残る（空・字数超過も）", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  const long = "x".repeat(5000);
  await radio(page, "iphone").check();
  await input(page, "what").fill(long);
  await input(page, "summary").fill("half written");
  await page.reload();
  await expect(radio(page, "iphone")).toBeChecked();
  await expect(input(page, "version")).toHaveValue("");
  await expect(input(page, "summary")).toHaveValue("half written");
  await expect(input(page, "what")).toHaveValue(long);
  await pick(page, "en").click();
  await expect(input(page, "summary")).toHaveValue("half written");
  await expect(input(page, "what")).toHaveValue(long);
  expect((await draft(page)).texts).toEqual({
    platform: "iphone",
    summary: "half written",
    what: long,
  });
});
test("T8 4項目が埋まっていても再読み込みでフォームに留まりpreviewを呼ばない", async ({
  page,
  context,
}) => {
  await setup(context);
  const previews = recordPreviews(page);
  await open(page);
  await fillForm(page);
  const before = await draft(page);
  await page.reload();
  await expectForm(page);
  await page.waitForTimeout(300);
  expect(previews).toHaveLength(0);
  await expect(radio(page, "mac")).toBeChecked();
  for (const [id, value] of [
    ["version", "macOS 27.2"],
    ["summary", "Example"],
    ["what", "Observed"],
  ])
    await expect(input(page, id)).toHaveValue(value);
  expect(await draft(page)).toEqual(before);
  // Also after a review was made.
  await pick(page, "review").click();
  await expect(pick(page, "preview-title")).toBeVisible();
  await page.reload();
  await expectForm(page);
  await page.waitForTimeout(300);
  expect(previews).toHaveLength(1);
});
test("T8 確認のあと文字を変えると確認の内容を捨てる", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  await fill(page);
  expect((await draft(page)).sent).not.toBeNull();
  await pick(page, "back").click();
  await input(page, "what").fill("rewriting");
  expect((await draft(page)).sent).toBeNull();
  await page.reload();
  await expect(input(page, "what")).toHaveValue("rewriting");
  await expectForm(page);
  await pick(page, "review").click();
  await expect(pick(page, "preview-title")).toBeVisible();
  expect((await draft(page)).sent?.answers.what).toBe("rewriting");
});
test("T8 再読み込みで下書きと送信IDを保持", async ({ page, context }) => {
  await setup(context);
  await open(page);
  await radio(page, "mac").check();
  const before = await draft(page);
  await page.reload();
  await expect(radio(page, "mac")).toBeChecked();
  expect(await draft(page)).toEqual(before);
});
test("T8 下書きを消すと入力と文が消え送信IDが変わる", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  await input(page, "summary").fill("Example");
  await pick(page, "review").click();
  await expect(page.locator(".report-field-error")).toHaveCount(3);
  const before = await draft(page);
  await pick(page, "clear").click();
  const after = await draft(page);
  expect(after.submissionId).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(after.submissionId).not.toBe(before.submissionId);
  expect(after.texts).toEqual({});
  await expect(input(page, "summary")).toHaveValue("");
  await expect(page.locator(".report-field-error")).toHaveCount(0);
  await expect(radio(page, "mac")).toBeFocused();
});
test("T8 保存不可でも入力可能", async ({ page, context }) => {
  await context.addInitScript(
    "Storage.prototype.setItem = () => { throw new Error('disabled'); };",
  );
  await setup(context);
  await open(page);
  const notice = page.getByText("この環境では下書きを保存できません。");
  await expect(notice).toHaveCount(1);
  await radio(page, "mac").check();
  await expect(notice).toHaveCount(0);
  await fillForm(page);
  await pick(page, "review").click();
  await expect(pick(page, "preview-title")).toBeVisible();
  await expect(notice).toHaveCount(0);
  // Nothing was kept, so reopening starts empty.
  await page.reload();
  await expect(radio(page, "mac")).not.toBeChecked();
  await expect(input(page, "summary")).toHaveValue("");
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
  await expect(pick(page, "clear-notice")).toHaveAttribute("role", "status");
  await expect(page.getByText("下書きを保存できません")).toHaveCount(0);
});
const freshDraft = (overrides: object = {}) =>
  JSON.stringify({
    format: 2,
    appId: "laploupe",
    texts: {},
    language: "ja",
    startedAt: Date.now(),
    idAt: Date.now(),
    submissionId: "N".repeat(22),
    state: "unsent",
    sending: false,
    sent: null,
    ...overrides,
  });
for (const [name, value] of [
  ["JSONでない", "{broken"],
  ["版の印が無い", freshDraft({ format: undefined })],
  ["版の印が違う", freshDraft({ format: 1 })],
  ["書いた文字が文字列でない", freshDraft({ texts: { summary: 1 } })],
  ["送信中なのに送った内容が無い", freshDraft({ sending: true })],
  [
    "結果不明で送った答えが無い",
    freshDraft({ state: "unknown", sent: formatted }),
  ],
] as const)
  test("T8 壊れた下書きを破棄（" + name + "）", async ({ page, context }) => {
    await setup(context);
    await seed(page, site, value);
    await open(page);
    const saved = await draft(page);
    expect(saved.texts).toEqual({});
    expect(saved.state).toBe("unsent");
    expect(saved.submissionId).not.toBe("N".repeat(22));
  });
// The shape the chat screen (3b9b0f3) saved.
const oldDraft = (state: "unsent" | "sending" | "unknown") =>
  JSON.stringify({
    appId: "laploupe",
    answers: {
      platform: "mac",
      os: "macOS",
      summary: "Old",
      what: "Old what",
      steps: "Old steps",
      expected: "",
      appVersion: "",
      device: "",
      logger: "",
    },
    pending: {},
    language: "ja",
    startedAt: Date.now(),
    idAt: Date.now(),
    submissionId: "O".repeat(22),
    state: state === "unknown" ? "unknown" : "unsent",
    sending: state === "sending",
    sent: state === "unsent" ? null : formatted,
  });
for (const state of ["unsent", "sending", "unknown"] as const)
  test(
    "T8 古い形の下書き（" +
      state +
      "）は旧版の画面では使え新しい画面で開くと消える",
    async ({ page, context }) => {
      await setup(context);
      // The published screen accepts it, so the shape is the real one.
      await seed(page, published, oldDraft(state));
      await page.goto(published + "/report/");
      await expect(page.locator("#clear")).toBeVisible();
      expect(
        await page.evaluate(
          `JSON.parse(localStorage.getItem("${storage}")).submissionId`,
        ),
      ).toBe("O".repeat(22));
      await seed(page, site, oldDraft(state));
      await open(page);
      await expectForm(page);
      const saved = await draft(page);
      expect(saved.format).toBe(2);
      expect(saved.submissionId).not.toBe("O".repeat(22));
      expect(saved.texts).toEqual({});
      expect(saved.state).toBe("unsent");
    },
  );
test("T8 別のタブが鍵を持つ間は古い形の下書きは消えない", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  const old = oldDraft("unknown");
  await page.evaluate(
    ([key, raw]) => localStorage.setItem(key, raw),
    [storage, old],
  );
  const second = await context.newPage();
  await second.goto("/report/");
  await expect(
    second.getByRole("heading", { name: "別のタブで開いています" }),
  ).toBeVisible();
  expect(
    await second.evaluate<string>(`localStorage.getItem("${storage}")`),
  ).toBe(old);
  await page.close();
  await second.locator("#reopen").click();
  await expectForm(second);
  expect((await draft(second)).submissionId).not.toBe("O".repeat(22));
});
test("T8 今の質問に無い項目は残り送られない", async ({ page, context }) => {
  await setup(context);
  const previews = recordPreviews(page);
  await seed(
    page,
    site,
    freshDraft({
      texts: {
        platform: "mac",
        os: "macOS",
        steps: "Steps",
        version: "1.0",
        summary: "Example",
        what: "Observed",
      },
    }),
  );
  await open(page);
  await expect(input(page, "version")).toHaveValue("1.0");
  await pick(page, "review").click();
  await expect(pick(page, "preview-title")).toBeVisible();
  expect(previews[0].answers).toEqual({
    platform: "mac",
    version: "1.0",
    summary: "Example",
    what: "Observed",
  });
  expect((await draft(page)).texts).toMatchObject({
    os: "macOS",
    steps: "Steps",
  });
  await send(page);
  await expectReceipt(page);
});
for (const [name, prepare] of [
  ["何も書いていない", async () => {}],
  [
    "versionだけ空",
    async (page: Page) => {
      await radio(page, "mac").check();
      await input(page, "summary").fill("Example");
      await input(page, "what").fill("Observed");
    },
  ],
  ["全部書いた", (page: Page) => fillForm(page)],
  [
    "結果不明",
    async (page: Page) => {
      await mockReport(page, 504, { outcome: "unknown" });
      await fill(page);
      await send(page);
      await expectLocked(page);
    },
  ],
] as const)
  test(
    "T8 新しい形の下書き（" + name + "）を公開中の画面で開くと捨てられる",
    async ({ page, context }) => {
      await setup(context);
      await open(page);
      await prepare(page);
      const raw = await page.evaluate<string>(
        `localStorage.getItem("${storage}")`,
      );
      const id = (JSON.parse(raw) as Draft).submissionId;
      await page.close();
      const old = await context.newPage();
      await seed(old, published, raw);
      await old.goto(published + "/report/");
      // The chat screen starts over with its own first question.
      await expect(old.locator("#choice-mac")).toBeVisible();
      await expect(old.locator("#new-report")).toHaveCount(0);
      const saved = await old.evaluate<Record<string, unknown>>(
        `JSON.parse(localStorage.getItem("${storage}"))`,
      );
      expect(saved.submissionId).not.toBe(id);
      expect(saved.format).toBeUndefined();
      expect(saved.texts).toBeUndefined();
      expect(saved.answers).toEqual({});
    },
  );
test("T8 任意の項目を持つ架空のアプリは任意と出て空欄で送れる", async ({
  page,
  context,
}) => {
  await setup(context, false, [optionalApp]);
  const previews = recordPreviews(page);
  await open(page);
  await expect(pick(page, "box-logger").locator("label").first()).toHaveText(
    "計測器任意",
  );
  await expect(page.locator(".report-optional")).toHaveText(["任意"]);
  await pick(page, "en").click();
  await expect(page.locator(".report-optional")).toHaveText(["Optional"]);
  await pick(page, "ja").click();
  await fillForm(page);
  await input(page, "logger").fill("\u200b ");
  await pick(page, "review").click();
  await expect(pick(page, "preview-title")).toBeVisible();
  expect(previews[0].answers).toEqual({
    platform: "mac",
    version: "macOS 27.2",
    summary: "Example",
    what: "Observed",
  });
  await send(page);
  await expectReceipt(page);
});
test("T8 2つ目のアプリは未選択から選び替えると答え・送信ID・開始時刻が替わる", async ({
  page,
  context,
}) => {
  const second: App = { ...apps[0], id: "second", name: "Second app" };
  await setup(context, false, [...apps, second]);
  await open(page);
  await expect(page.getByRole("heading", { name: "oudon" })).toBeVisible();
  await expect(pick(page, "box-app").locator("legend")).toHaveText(
    "どのアプリですか",
  );
  await expect(radio(page, "laploupe", "app")).not.toBeChecked();
  await expect(radio(page, "second", "app")).not.toBeChecked();
  await expect(pick(page, "box-platform")).toHaveCount(0);
  await pick(page, "review").click();
  await expect(fieldError(page, "app")).toHaveText("選んでください。");
  await expect(radio(page, "laploupe", "app")).toBeFocused();
  await radio(page, "laploupe", "app").check();
  await expect(page.getByRole("heading", { name: "LapLoupe" })).toBeVisible();
  await expect(pick(page, "box-platform")).toBeVisible();
  await fillForm(page);
  const before = await draft(page);
  expect(before.appId).toBe("laploupe");
  await page.waitForTimeout(20);
  await radio(page, "second", "app").check();
  await expect(page.getByRole("heading", { name: "Second app" })).toBeVisible();
  const after = await draft(page);
  expect(after.appId).toBe("second");
  expect(after.texts).toEqual({});
  expect(after.submissionId).not.toBe(before.submissionId);
  expect(after.startedAt).toBeGreaterThan(before.startedAt);
  await expect(input(page, "summary")).toHaveValue("");
  await fillForm(page);
  await pick(page, "review").click();
  await expect(pick(page, "preview-title")).toBeVisible();
});
test("T8 キーボードだけで確認と送信（ラジオは矢印）", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  await expect(radio(page, "mac")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(radio(page, "windows")).toBeChecked();
  await expect(radio(page, "windows")).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(radio(page, "mac")).toBeChecked();
  await page.keyboard.press("Tab");
  await expect(input(page, "version")).toBeFocused();
  await page.keyboard.insertText("macOS 27.2");
  await page.keyboard.press("Tab");
  await page.keyboard.insertText("Example");
  await page.keyboard.press("Tab");
  await page.keyboard.insertText("Observed");
  await page.keyboard.press("Tab");
  await expect(pick(page, "review")).toBeFocused();
  await page.keyboard.press("Enter");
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
  // The band comes before the form's fields.
  expect(
    await page.evaluate(
      `!!(document.querySelector(".report-notice").compareDocumentPosition(document.querySelector("#box-platform")) & Node.DOCUMENT_POSITION_FOLLOWING)`,
    ),
  ).toBe(true);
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
  expect(body).toContain("### 概要 / Description");
  expect(body).not.toContain("何をしたら");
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
  await expect(input(page, "summary")).toHaveValue(literal);
  await page.reload();
  await expect(input(page, "summary")).toHaveValue(literal);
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
  await fillAnswers(page);
  await expect(pick(page, "retry")).toBeVisible();
  await expect(pick(page, "submit")).toHaveCount(0);
  await expect(
    page.getByText("届いたか確認できませんでした。", { exact: false }),
  ).toHaveCount(0);
  await pick(page, "copy").click();
  await expect
    .poll(() => page.evaluate("navigator.clipboard.readText()"))
    .toBe(
      listText({
        platform: "Mac",
        version: "macOS 27.2",
        summary: "Example",
        what: "Observed",
      }),
    );
  await page.unroute(api + "/preview");
  await pick(page, "retry").click();
  await expect(pick(page, "preview-title")).toBeVisible();
});
test("T9 確認画面を作れないときのコピーは任意の空欄を（なし）と出す", async ({
  page,
  context,
}) => {
  await setup(context, false, [optionalApp]);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await routeApi(page, "/preview", (route) =>
    route.fulfill({
      status: 503,
      json: { outcome: "unknown" },
      headers: corsHeaders,
    }),
  );
  await open(page);
  await fillAnswers(page);
  await expect(pick(page, "retry")).toBeVisible();
  await pick(page, "copy").click();
  const expected = (
    none: string,
    names: (q: App["questions"][number]) => string,
  ) =>
    optionalApp.questions
      .map(
        (q) =>
          names(q) +
          "\n" +
          ((
            {
              platform: "Mac",
              version: "macOS 27.2",
              summary: "Example",
              what: "Observed",
            } as Record<string, string>
          )[q.id] ?? none),
      )
      .join("\n\n");
  await expect
    .poll(() => page.evaluate("navigator.clipboard.readText()"))
    .toBe(expected("（なし）", (q) => q.ja));
  await pick(page, "en").click();
  await pick(page, "copy").click();
  await expect
    .poll(() => page.evaluate("navigator.clipboard.readText()"))
    .toBe(expected("(None)", (q) => q.en));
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
  await fillAnswers(page);
  await page.clock.fastForward(45001);
  await expect(pick(page, "retry")).toBeVisible();
  await expect(pick(page, "submit")).toHaveCount(0);
  await expect(
    page.getByText("届いたか確認できませんでした。", { exact: false }),
  ).toHaveCount(0);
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
    "受け付けられませんでした",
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
      expect((await draft(page)).texts).toEqual(before.texts);
      if (status !== 400) await expect(pick(page, "submit")).toBeDisabled();
      if (status !== 400 && status !== 409)
        expect(
          await page.evaluate<number>("verification.resets"),
        ).toBeGreaterThan(0);
      await page.unroute(api + "/reports");
      if (status === 400) {
        await pick(page, "review").click();
        await expect(pick(page, "preview-title")).toBeVisible();
      }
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
test("T10 unknown後の再読み込みでも編集不可", async ({ page, context }) => {
  await setup(context);
  await mockReport(page, 504, { outcome: "unknown" });
  await open(page);
  await fill(page);
  await send(page);
  await expectLocked(page);
  await expect(pick(page, "review")).toHaveCount(0);
  await page.reload();
  await expectLocked(page);
  await expect(pick(page, "review")).toHaveCount(0);
});
for (const [name, status, body, expected] of [
  ["not_created", 403, { outcome: "not_created" }, "1分"],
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
  await expect(fieldError(page, "summary")).toBeVisible();
  await page.reload();
  await expectForm(page);
  await expect(input(page, "summary")).toHaveValue("Example");
  expect((await draft(page)).state).toBe("unsent");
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
test("T10 新しい報告として送ると新IDで書いた文字を引き継ぐ", async ({
  page,
  context,
}) => {
  await setup(context);
  await mockReport(page, 504, { outcome: "unknown" });
  await open(page);
  await fill(page);
  const before = await draft(page);
  await send(page);
  await expectLocked(page);
  await pick(page, "new-report").click();
  await expectForm(page);
  const after = await draft(page);
  expect(after.submissionId).not.toBe(before.submissionId);
  expect(after.texts).toEqual(before.texts);
  expect(after.sent).toBeNull();
  expect(after.state).toBe("unsent");
  await expect(input(page, "summary")).toHaveValue("Example");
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
  await pick(page, "review").click();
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
test("T10 30日超過で新しいID・文字を引き継いで確認を作り直し注意を出す", async ({
  page,
  context,
}) => {
  await setup(context);
  const previews = recordPreviews(page);
  await open(page);
  await fill(page);
  const before = await draft(page);
  await page.evaluate(
    `const d = JSON.parse(localStorage.getItem("${storage}")); d.idAt -= 31*86400000; localStorage.setItem("${storage}",JSON.stringify(d));`,
  );
  await page.reload();
  await expectForm(page);
  await pick(page, "review").click();
  await expect(pick(page, "preview-title")).toBeVisible();
  await send(page);
  await expect(page.getByText("30日", { exact: false })).toBeVisible();
  await expect(pick(page, "preview-title")).toBeVisible();
  const after = await draft(page);
  expect(after.submissionId).not.toBe(before.submissionId);
  expect(after.texts).toEqual(before.texts);
  expect(after.startedAt).toBe(before.startedAt);
  expect(previews.at(-1)).toEqual({
    appId: "laploupe",
    submissionId: after.submissionId,
    answers: before.sent?.answers,
  });
  await page.reload();
  await expect(page.getByText("30日", { exact: false })).toBeVisible();
  await pick(page, "review").click();
  await send(page);
  await expectReceipt(page);
  await expect(page.getByText("30日", { exact: false })).toHaveCount(0);
});
test("T10 未送信の409は同じ送信IDで確認を作り直す", async ({
  page,
  context,
}) => {
  await setup(context);
  const previews = recordPreviews(page);
  await mockReport(page, 409, {
    outcome: "not_created",
    reason: "preview_changed",
  });
  await open(page);
  await fill(page);
  const before = await draft(page);
  await send(page);
  await expect(page.getByText("確認した内容", { exact: false })).toBeVisible();
  await expect(pick(page, "preview-title")).toBeVisible();
  expect(previews).toHaveLength(2);
  expect(previews[1].submissionId).toBe(before.submissionId);
  expect((await draft(page)).submissionId).toBe(before.submissionId);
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
      baseURL: site,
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
      baseURL: site,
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
test("T8 必須空白とUnicodeコードポイント上限", async ({ page, context }) => {
  await setup(context);
  await open(page);
  await fillForm(page, "Example", { version: "  " });
  await pick(page, "review").click();
  await expect(fieldError(page, "version")).toHaveText("入力してください。");
  await input(page, "version").fill("😀".repeat(81));
  await pick(page, "review").click();
  await expect(input(page, "version")).toBeFocused();
  await expect(input(page, "version")).toHaveAttribute("aria-invalid", "true");
  await expect(pick(page, "preview-title")).toHaveCount(0);
  await input(page, "version").fill(" " + "😀".repeat(80) + " ");
  await pick(page, "review").click();
  await expect(pick(page, "preview-title")).toBeVisible();
  expect((await draft(page)).sent?.answers.version).toBe("😀".repeat(80));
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
for (const [name, status, body] of [
  ["409", 409, { outcome: "not_created", reason: "preview_changed" }],
  [
    "400（今の項目）",
    400,
    { outcome: "not_created", reason: "invalid_field", field: "summary" },
  ],
  [
    "400（知らない項目）",
    400,
    { outcome: "not_created", reason: "invalid_field", field: "os" },
  ],
  [
    "400（固定の名前）",
    400,
    { outcome: "not_created", reason: "invalid_field", field: "hash" },
  ],
  ["400（名前なし）", 400, { outcome: "not_created", reason: "invalid_field" }],
] as const)
  test(
    "T10 結果不明の間の" +
      name +
      "は待っても送れないと案内する（再読み込み後も）",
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
      const check = async () => {
        await expect(
          page.getByText("待っても送れません", { exact: false }),
        ).toBeVisible();
        await expect(page.getByText("1分待って", { exact: false })).toHaveCount(
          0,
        );
        await expect(pick(page, "submit")).toHaveCount(0);
        await expect(pick(page, "new-report")).toBeVisible();
        await expect(pick(page, "copy")).toBeVisible();
        await expect(pick(page, "review")).toHaveCount(0);
        await expect(page.locator(".report-field-error")).toHaveCount(0);
        expect((await draft(page)).state).toBe("unknown");
      };
      await check();
      await page.reload();
      await check();
    },
  );
test("T10 戻って直すはフォームへ戻りエラーを出さず最初の項目へフォーカス（確認画面）", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  await fill(page);
  await pick(page, "back").click();
  await expectForm(page);
  await expect(radio(page, "mac")).toBeFocused();
  await expect(page.locator(".report-field-error")).toHaveCount(0);
  await expect(pick(page, "copy")).toHaveCount(0);
  await expect(input(page, "what")).toHaveValue("Observed");
});
test("T10 戻って直すはフォームへ戻りエラーを出さず最初の項目へフォーカス（確認画面を作れない）", async ({
  page,
  context,
}) => {
  await setup(context);
  await routeApi(page, "/preview", (route) =>
    route.fulfill({
      status: 503,
      json: { outcome: "unknown" },
      headers: corsHeaders,
    }),
  );
  await open(page);
  await radio(page, "ipad").check();
  await fillForm(page, "Example", { platform: "ipad" });
  await pick(page, "review").click();
  await expect(pick(page, "retry")).toBeVisible();
  await pick(page, "back").click();
  await expectForm(page);
  await expect(radio(page, "ipad")).toBeFocused();
  await expect(page.locator(".report-field-error")).toHaveCount(0);
  await expect(pick(page, "copy")).toHaveCount(0);
});
test("T10 previewの400（今の項目）はその項目に文とフォーカス・コピーは入力を並べた文", async ({
  page,
  context,
}) => {
  await setup(context);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await routeApi(page, "/preview", (route) =>
    route.fulfill({
      status: 400,
      json: { outcome: "not_created", reason: "invalid_field", field: "what" },
      headers: corsHeaders,
    }),
  );
  await open(page);
  await fillAnswers(page);
  await expectForm(page);
  await expect(fieldError(page, "what")).toHaveText(
    "受け付けられませんでした。受付側が更新された可能性があります。直しても同じなら、ページを開き直してください（入力は残ります）。",
  );
  await expect(input(page, "what")).toBeFocused();
  await expect(input(page, "what")).toHaveAttribute("aria-invalid", "true");
  await pick(page, "copy").click();
  await expect
    .poll(() => page.evaluate("navigator.clipboard.readText()"))
    .toBe(
      listText({
        platform: "Mac",
        version: "macOS 27.2",
        summary: "Example",
        what: "Observed",
      }),
    );
  await pick(page, "en").click();
  await expect(fieldError(page, "what")).toHaveText(
    "Not accepted. The service may have been updated. If it still fails after you correct it, reload this page (your input is kept).",
  );
  // Rewriting the field removes the server's sentence.
  await input(page, "what").fill("Observed again");
  await expect(fieldError(page, "what")).toHaveCount(0);
});
test("T10 未送信reportsの400（今の項目）はその項目に文・コピーは確認と同じで文字を変えると入力を並べた文", async ({
  page,
  context,
}) => {
  await setup(context);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await mockReport(page, 400, {
    outcome: "not_created",
    reason: "invalid_field",
    field: "platform",
  });
  await open(page);
  await fill(page);
  const exact =
    (await pick(page, "preview-title").textContent()) +
    "\n\n" +
    (await pick(page, "preview-body").textContent());
  await send(page);
  await expectForm(page);
  await expect(fieldError(page, "platform")).toContainText(
    "受け付けられませんでした。",
  );
  await expect(radio(page, "mac")).toBeFocused();
  await pick(page, "copy").click();
  await expect
    .poll(() => page.evaluate("navigator.clipboard.readText()"))
    .toBe(exact);
  await radio(page, "windows").check();
  await expect(fieldError(page, "platform")).toHaveCount(0);
  await pick(page, "copy").click();
  await expect
    .poll(() => page.evaluate("navigator.clipboard.readText()"))
    .toBe(
      listText({
        platform: "Windows",
        version: "macOS 27.2",
        summary: "Example",
        what: "Observed",
      }),
    );
});
for (const path of ["/preview", "/reports"] as const)
  test(
    "T10 " +
      path +
      "の400（今の質問に無い名前）はフォームの先頭に開き直しの案内（日英）",
    async ({ page, context }) => {
      await setup(context);
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await routeApi(page, path, (route) =>
        route.fulfill({
          status: 400,
          json: {
            outcome: "not_created",
            reason: "invalid_field",
            field: "os",
          },
          headers: corsHeaders,
        }),
      );
      await open(page);
      if (path === "/preview") await fillAnswers(page);
      else {
        await fill(page);
        await send(page);
      }
      await expectForm(page);
      const top = page.locator(".report-form > p.report-error").first();
      await expect(top).toHaveText(
        "受付側が更新されました。ページを開き直してください（入力は残ります）。",
      );
      await expect(top).toBeFocused();
      await expect(page.locator(".report-field-error")).toHaveCount(0);
      // The review still matches the text after a /reports 400; a /preview
      // 400 has none, so the typed answers are listed.
      await pick(page, "copy").click();
      await expect
        .poll(() => page.evaluate("navigator.clipboard.readText()"))
        .toBe(
          path === "/reports"
            ? formatted.title + "\n\n" + formatted.body
            : listText({
                platform: "Mac",
                version: "macOS 27.2",
                summary: "Example",
                what: "Observed",
              }),
        );
      await pick(page, "en").click();
      await expect(
        page.locator(".report-form > p.report-error").first(),
      ).toHaveText(
        "The service was updated. Please reload this page (your input is kept).",
      );
      await page.reload();
      await expect(page.locator(".report-form > p.report-error")).toHaveCount(
        0,
      );
      await expect(input(page, "summary")).toHaveValue("Example");
    },
  );
for (const field of [
  "body",
  "appId",
  "submissionId",
  "answers",
  "consent",
  "hash",
  "honeypot",
  "startedAt",
  "turnstileToken",
  undefined,
] as const) {
  const label = field ?? "名前なし";
  test(
    "T10 previewの400（固定の名前 " + label + "）は確認画面を作れない画面",
    async ({ page, context }) => {
      await setup(context);
      await routeApi(page, "/preview", (route) =>
        route.fulfill({
          status: 400,
          json: { outcome: "not_created", reason: "invalid_field", field },
          headers: corsHeaders,
        }),
      );
      await open(page);
      await fillAnswers(page);
      await expect(pick(page, "retry")).toBeVisible();
      await expect(pick(page, "review")).toHaveCount(0);
      await expect(pick(page, "copy")).toBeVisible();
    },
  );
  test(
    "T10 未送信reportsの400（固定の名前 " + label + "）は確認画面に残る",
    async ({ page, context }) => {
      await setup(context);
      await mockReport(page, 400, {
        outcome: "not_created",
        reason: "invalid_field",
        field,
      });
      await open(page);
      await fill(page);
      await send(page);
      await expect(
        page.getByText("入力を確認して直してください。"),
      ).toBeVisible();
      await expect(pick(page, "preview-title")).toBeVisible();
      await expect(pick(page, "back")).toBeVisible();
      await expect(pick(page, "review")).toHaveCount(0);
      expect((await draft(page)).state).toBe("unsent");
    },
  );
}
test("T10 任意の項目を空けて結果不明→再読み込みでも結果不明のまま同じ内容で再送", async ({
  page,
  context,
}) => {
  await setup(context, false, [optionalApp]);
  const sent: { answers: object; hash: string; submissionId: string }[] = [];
  await routeApi(page, "/reports", async (route) => {
    sent.push(route.request().postDataJSON() as (typeof sent)[number]);
    await route.fulfill(
      sent.length === 1
        ? { status: 504, json: { outcome: "unknown" }, headers: corsFor(route) }
        : { status: 201, json: success, headers: corsFor(route) },
    );
  });
  await open(page);
  await fill(page);
  await send(page);
  await expectLocked(page);
  await page.reload();
  await expectLocked(page);
  expect((await draft(page)).state).toBe("unknown");
  await send(page);
  await expectReceipt(page);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toMatchObject({
    answers: sent[0].answers,
    hash: sent[0].hash,
    submissionId: sent[0].submissionId,
  });
  expect(Object.keys(sent[0].answers)).not.toContain("logger");
});
test("T10 質問の組が替わっても結果不明の下書きは捨てられず送った答えのまま再送", async ({
  page,
  context,
}) => {
  await setup(context);
  const sent: { answers: object; hash: string }[] = [];
  await routeApi(page, "/reports", async (route) => {
    sent.push(route.request().postDataJSON() as (typeof sent)[number]);
    await route.fulfill(
      sent.length === 1
        ? { status: 504, json: { outcome: "unknown" }, headers: corsFor(route) }
        : { status: 201, json: success, headers: corsFor(route) },
    );
  });
  await open(page);
  await fill(page);
  await send(page);
  await expectLocked(page);
  const before = await draft(page);
  // The service now asks the nine questions.
  await routeEmulated(page, "/apps", oldApp);
  await page.reload();
  await expectLocked(page);
  expect(await draft(page)).toEqual(before);
  await send(page);
  await expectReceipt(page);
  expect(sent[1]).toMatchObject({
    answers: sent[0].answers,
    hash: sent[0].hash,
  });
});
async function fillOld(page: Page) {
  await radio(page, "mac").check();
  await input(page, "os").fill("macOS 27.2");
  await input(page, "summary").fill("Example");
  await input(page, "what").fill("Observed");
  await input(page, "steps").fill("Steps");
}
test("T10 新しい画面と古い質問（9項目）で入力・確認・送信できる", async ({
  page,
  context,
}) => {
  await setup(context);
  for (const path of ["/apps", "/preview", "/reports"])
    await routeEmulated(page, path, oldApp);
  await open(page);
  for (const q of oldApp.questions)
    await expect(pick(page, "box-" + q.id)).toBeVisible();
  await expect(page.locator(".report-optional")).toHaveCount(4);
  await expect(page.locator(".report-hint")).toHaveCount(0);
  await fillOld(page);
  await pick(page, "review").click();
  await expect(pick(page, "preview-title")).toBeVisible();
  await expect(pick(page, "preview-body")).toContainText(
    "### OS とそのバージョン / OS and version",
  );
  await send(page);
  await expectReceipt(page);
});
test("T10 開いたまま9→4に替わるとpreviewと未送信reportsで開き直しの文（日英）・開き直すと入力が残り送れる", async ({
  page,
  context,
  request,
}) => {
  await control(request, "reset");
  await setup(context, true);
  for (const path of ["/apps", "/preview", "/reports"])
    await routeEmulated(page, path, oldApp);
  await open(page);
  await fillOld(page);
  await pick(page, "review").click();
  await expect(pick(page, "preview-title")).toBeVisible();
  // The worker now asks the four questions (the real one on 8787).
  await page.unroute(api + "/reports");
  await send(page);
  await expectForm(page);
  await expect(fieldError(page, "os")).toContainText(
    "ページを開き直してください（入力は残ります）",
  );
  await expect(input(page, "os")).toBeFocused();
  await page.unroute(api + "/preview");
  await pick(page, "review").click();
  await expect(fieldError(page, "os")).toContainText(
    "ページを開き直してください（入力は残ります）",
  );
  await pick(page, "en").click();
  await expect(fieldError(page, "os")).toContainText(
    "reload this page (your input is kept)",
  );
  await page.unroute(api + "/apps");
  await page.reload();
  await expect(pick(page, "box-os")).toHaveCount(0);
  await expect(radio(page, "mac")).toBeChecked();
  await expect(input(page, "summary")).toHaveValue("Example");
  await expect(input(page, "what")).toHaveValue("Observed");
  // The newly required field stops the review until it is filled.
  await pick(page, "review").click();
  await expect(input(page, "version")).toBeFocused();
  await input(page, "version").fill("LapLoupe 2.0, macOS 27.2");
  await pick(page, "review").click();
  await expect(pick(page, "preview-title")).toBeVisible();
  await send(page);
  await expect(page.getByRole("heading", { name: /#1/ })).toBeVisible();
  const issues = (await (await request.get(api + "/__e2e/issues")).json()) as {
    body: string;
  }[];
  expect(issues[0].body).not.toContain("### OS");
  expect(issues[0].body).not.toContain("Steps");
});
test("T10 開いたまま4→9に替わるとpreviewと未送信reportsで開き直しの文（日英）・開き直すと入力が残り送れる", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  await fillForm(page);
  await pick(page, "review").click();
  await expect(pick(page, "preview-title")).toBeVisible();
  // The worker now asks the nine questions.
  await routeEmulated(page, "/reports", oldApp);
  await send(page);
  await expectForm(page);
  await expect(fieldError(page, "version")).toContainText(
    "ページを開き直してください（入力は残ります）",
  );
  await routeEmulated(page, "/preview", oldApp);
  await pick(page, "review").click();
  await expect(fieldError(page, "version")).toContainText(
    "ページを開き直してください（入力は残ります）",
  );
  await expect(input(page, "version")).toBeFocused();
  await pick(page, "en").click();
  await expect(fieldError(page, "version")).toContainText(
    "reload this page (your input is kept)",
  );
  await routeEmulated(page, "/apps", oldApp);
  await page.reload();
  await expect(pick(page, "box-version")).toHaveCount(0);
  await expect(radio(page, "mac")).toBeChecked();
  await expect(input(page, "summary")).toHaveValue("Example");
  await pick(page, "review").click();
  await expect(input(page, "os")).toBeFocused();
  await input(page, "os").fill("macOS 27.2");
  await input(page, "steps").fill("Steps");
  await pick(page, "review").click();
  await expect(pick(page, "preview-title")).toBeVisible();
  await send(page);
  await expectReceipt(page);
  expect(await page.evaluate(`localStorage.getItem("${storage}")`)).toBeNull();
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
        version: "LapLoupe 2.0, macOS 27.2",
        summary: "Alarm",
        what: "What",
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
  for (const id of [
    "field-summary",
    "choice-platform-mac",
    "review",
    "clear",
    "submit",
    "new-report",
  ])
    await expect(pick(page, id)).toHaveCount(0);
}
async function typeSummary(page: Page, text: string) {
  await radio(page, "mac").check();
  await input(page, "summary").fill(text);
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
  await expect(input(page, "summary")).toHaveValue("first tab");
  await input(page, "summary").fill("first tab, edited");
  await page.close();
  await second.locator("#reopen").focus();
  await second.keyboard.press("Enter");
  await expect(input(second, "summary")).toHaveValue("first tab, edited");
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
  await expect(input(second, "summary")).toHaveValue("first tab");
  await input(second, "summary").fill("second tab");
  await input(page, "summary").fill("late write");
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
test("T10 成功のあとの新しい報告は別のタブの下書きを消さずフォームで開く", async ({
  page,
  context,
}) => {
  await setup(context);
  const previews = recordPreviews(page);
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
  await fillForm(second, "second tab");
  await second.close();
  await pick(page, "new-report").click();
  // A complete unsent draft opens the form without a review.
  await expectForm(page);
  await expect(input(page, "summary")).toHaveValue("second tab");
  expect(previews).toHaveLength(1);
  await input(page, "summary").fill("saved again");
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
  await expect(radio(second, "mac")).toBeVisible();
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
  await expect(radio(third, "mac")).toBeVisible();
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
  await expect(radio(page, "mac")).toBeVisible();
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
  await expect(radio(page, "mac")).toBeVisible();
  const next = await draft(page);
  expect(next.submissionId).not.toBe(before);
  expect(next.texts).toEqual({});
  expect(next.state).toBe("unsent");
});

// Real history navigation in Chrome with the back/forward cache, which Playwright
// turns off by default. Each pageshow is recorded so a restore from the cache is
// proved, not assumed; the screen itself reloads after such a restore.
async function withBackForwardCache(
  run: (context: BrowserContext) => Promise<void>,
) {
  const browser = await chromium.launch({
    channel: "chrome",
    ignoreDefaultArgs: ["--disable-back-forward-cache"],
  });
  try {
    const context = await browser.newContext({
      locale: "ja-JP",
      baseURL: site,
    });
    await context.addInitScript(`addEventListener("pageshow", (event) => {
      if (location.pathname !== "/report/") return;
      const list = JSON.parse(sessionStorage.getItem("pageshows") ?? "[]");
      list.push(event.persisted);
      sessionStorage.setItem("pageshows", JSON.stringify(list));
    });`);
    await run(context);
  } finally {
    await browser.close();
  }
}
const pageshows = (page: Page) =>
  page.evaluate<boolean[]>(
    `JSON.parse(sessionStorage.getItem("pageshows") ?? "[]")`,
  );
async function leaveAndReturn(page: Page, whileAway?: () => Promise<void>) {
  await page.goto("/");
  await expect(page.locator("h1")).toBeVisible();
  await whileAway?.();
  await page.goBack();
  // Restored from the cache (true), then reloaded by the screen (false).
  await expect.poll(() => pageshows(page)).toEqual([false, true, false]);
}
test("T8 実際の戻る（Chrome bfcache）で下書きが残り鍵を持ち直す", async () => {
  await withBackForwardCache(async (context) => {
    await setup(context, true);
    const page = await context.newPage();
    await open(page);
    await fillForm(page, "before leaving");
    const before = await stored(page);
    await leaveAndReturn(page, async () => {
      // While away the lock is free, and the draft is left alone.
      expect(await stored(page)).toBe(before);
    });
    await expect(input(page, "summary")).toHaveValue("before leaving");
    await expect(radio(page, "mac")).toBeChecked();
    expect(await stored(page)).toBe(before);
    const second = await context.newPage();
    await second.goto("/report/");
    await expectOtherTab(second);
  });
});
test("T8 実際の戻る（Chrome bfcache）で離れている間に別のタブが使えば別のタブで開いています", async () => {
  await withBackForwardCache(async (context) => {
    await setup(context, true);
    const page = await context.newPage();
    await open(page);
    await fillForm(page, "first tab");
    const second = await context.newPage();
    await leaveAndReturn(page, async () => {
      await open(second);
      await expect(input(second, "summary")).toHaveValue("first tab");
      await input(second, "summary").fill("second tab");
    });
    await expectOtherTab(page);
    expect(await stored(second)).toContain("second tab");
  });
});
for (const state of ["unsent", "unknown"] as const)
  test(
    "T10 実際の戻る（Chrome bfcache）で" + state + "の状態が変わらない",
    async ({ request }) => {
      await control(request, "reset");
      if (state === "unknown") await control(request, "fail-after-create");
      await withBackForwardCache(async (context) => {
        await setup(context, true);
        const page = await context.newPage();
        await open(page);
        await fill(page);
        if (state === "unknown") {
          await send(page);
          await expectLocked(page);
        }
        const before = await draft(page);
        await leaveAndReturn(page);
        expect(await draft(page)).toEqual(before);
        if (state === "unknown") await expectLocked(page);
        else await expectForm(page);
        const second = await context.newPage();
        await second.goto("/report/");
        await expectOtherTab(second);
      });
    },
  );

for (const path of ["/preview", "/reports"] as const)
  test(
    "T10 " +
      path +
      "の400（platform）は選んであるWindowsでなく最初のラジオへフォーカスする",
    async ({ page, context }) => {
      await setup(context);
      await routeApi(page, path, (route) =>
        route.fulfill({
          status: 400,
          json: {
            outcome: "not_created",
            reason: "invalid_field",
            field: "platform",
          },
          headers: corsHeaders,
        }),
      );
      await open(page);
      await fillForm(page, "Example", { platform: "windows" });
      await pick(page, "review").click();
      if (path === "/reports") {
        await expect(pick(page, "preview-title")).toBeVisible();
        await send(page);
      }
      await expectForm(page);
      await expect(fieldError(page, "platform")).toContainText(
        "受け付けられませんでした。",
      );
      await expect(radio(page, "windows")).toBeChecked();
      await expect(radio(page, "mac")).toBeFocused();
    },
  );
test("T8 検査のエラーは選んである欄があっても最初のラジオへフォーカスする（未選択）", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  await pick(page, "review").click();
  await expect(fieldError(page, "platform")).toHaveText("選んでください。");
  await expect(radio(page, "mac")).toBeFocused();
  // Returning to edit without a problem keeps the chosen radio focused.
  await fillForm(page, "Example", { platform: "ipad" });
  await pick(page, "review").click();
  await expect(pick(page, "preview-title")).toBeVisible();
  await pick(page, "back").click();
  await expect(radio(page, "ipad")).toBeFocused();
});
test("T8 長すぎから空にすると入力してくださいに替わり空から長すぎにすると字数の文だけになる", async ({
  page,
  context,
}) => {
  await setup(context);
  await open(page);
  await radio(page, "mac").check();
  await input(page, "version").fill("1.0");
  await input(page, "what").fill("Observed");
  const summary = input(page, "summary");
  // long -> empty
  await summary.fill("y".repeat(81));
  await pick(page, "review").click();
  await expect(summary).toBeFocused();
  await expect(fieldError(page, "summary")).toHaveCount(0);
  await expect(summary).toHaveAttribute("aria-invalid", "true");
  await summary.fill("");
  await expect(fieldError(page, "summary")).toHaveText("入力してください。");
  await expect(count(page, "summary")).not.toHaveClass(/report-error/);
  await expect(summary).toHaveAttribute("aria-invalid", "true");
  await expect(summary).toHaveAttribute(
    "aria-describedby",
    "hint-summary count-summary error-summary",
  );
  // empty -> long
  await summary.fill("y".repeat(82));
  await expect(fieldError(page, "summary")).toHaveCount(0);
  await expect(count(page, "summary")).toHaveText(
    "いま 82字／80字まで。あと2字減らしてください。",
  );
  await expect(summary).toHaveAttribute("aria-invalid", "true");
  await expect(summary).toHaveAttribute(
    "aria-describedby",
    "hint-summary count-summary",
  );
  // Fixed: every mark goes.
  await summary.fill("Example");
  await expect(fieldError(page, "summary")).toHaveCount(0);
  await expect(summary).toHaveAttribute("aria-invalid", "false");
  await expect(count(page, "summary")).not.toHaveClass(/report-error/);
});
test("T8 入力の途中で初めて保存に失敗したらその欄の直後に一度だけ知らせる（390px）", async ({
  page,
  context,
}) => {
  // Saving fails only once the description holds "full", as when storage fills up.
  await context.addInitScript(
    `const set = Storage.prototype.setItem; Storage.prototype.setItem = function (key, value) { if (String(value).includes("full")) throw new DOMException("quota", "QuotaExceededError"); set.call(this, key, value); };`,
  );
  await setup(context);
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  const notice = page.getByText("この環境では下書きを保存できません。");
  await input(page, "what").fill("half");
  await expect(notice).toHaveCount(0);
  // The empty live region is already there, takes no space, and is the node
  // that later receives the text.
  const before = await page.evaluate<{
    role: string | null;
    text: string;
    height: number;
    after: string | undefined;
  }>(`(() => {
    const slot = document.getElementById("status-what");
    window.slot = slot;
    return { role: slot.getAttribute("role"), text: slot.textContent, height: slot.getBoundingClientRect().height, after: slot.previousElementSibling?.id };
  })()`);
  expect(before).toEqual({
    role: "status",
    text: "",
    height: 0,
    after: "box-what",
  });
  await input(page, "what").fill("half full");
  await expect(notice).toHaveCount(1);
  await expect(pick(page, "save-notice")).toHaveAttribute("role", "status");
  expect(
    await page.evaluate(
      `window.slot === document.getElementById("save-notice") && window.slot.textContent`,
    ),
  ).toBe("この環境では下書きを保存できません。");
  // It sits right after the field being typed in, inside the viewport.
  expect(
    await page.evaluate(
      `document.querySelector("#box-what").nextElementSibling?.id`,
    ),
  ).toBe("save-notice");
  const box = await page.evaluate<{ top: number; bottom: number }>(
    `(() => { const r = document.querySelector("#save-notice").getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; })()`,
  );
  expect(box.top).toBeGreaterThanOrEqual(0);
  expect(box.bottom).toBeLessThanOrEqual(844);
  // It stays while typing goes on, and is not shown twice.
  await input(page, "what").pressSequentially(" more");
  await expect(notice).toHaveCount(1);
  await expect(input(page, "what")).toBeFocused();
  // The next choice or button dismisses it, and it is not shown again.
  await radio(page, "mac").check();
  await expect(notice).toHaveCount(0);
  await input(page, "what").fill("still full");
  await expect(notice).toHaveCount(0);
});
test("T8 保存できない通知は開いたときにもrole=statusで出る", async ({
  page,
  context,
}) => {
  await context.addInitScript(
    "Storage.prototype.setItem = () => { throw new Error('disabled'); };",
  );
  await setup(context);
  await open(page);
  await expect(pick(page, "save-notice")).toHaveAttribute("role", "status");
  await expect(pick(page, "save-notice")).toHaveText(
    "この環境では下書きを保存できません。",
  );
  // Only the filled region shows; the empty ones after each field take no space.
  for (const id of [
    "status-platform",
    "status-version",
    "status-summary",
    "status-what",
  ]) {
    await expect(pick(page, id)).toHaveAttribute("role", "status");
    await expect(pick(page, id)).toHaveText("");
    expect((await pick(page, id).boundingBox())?.height ?? 0).toBe(0);
  }
});
test("T8 未送信の下書きのアプリが今の設定に無いときは捨てずに文字を残す", async ({
  page,
  context,
}) => {
  await setup(context);
  await seed(
    page,
    site,
    freshDraft({
      appId: "removed",
      texts: { platform: "mac", summary: "Kept", what: "Kept what" },
    }),
  );
  await open(page);
  await expectForm(page);
  const saved = await draft(page);
  expect(saved.submissionId).toBe("N".repeat(22));
  expect(saved.appId).toBe("laploupe");
  expect(saved.texts).toEqual({
    platform: "mac",
    summary: "Kept",
    what: "Kept what",
  });
  await expect(input(page, "summary")).toHaveValue("Kept");
  await expect(radio(page, "mac")).toBeChecked();
});

test("T8 2つ目のアプリがある設定で未選択から選ぶと書いた文字を残し確認の内容は捨てる", async ({
  page,
  context,
}) => {
  const second: App = { ...apps[0], id: "second", name: "Second app" };
  await setup(context, false, [...apps, second]);
  await seed(
    page,
    site,
    freshDraft({
      appId: "removed",
      startedAt: 1700000000000,
      texts: { platform: "mac", summary: "Kept", what: "Kept what" },
      sent: { answers: { summary: "Kept" }, ...formatted },
    }),
  );
  await open(page);
  // The unknown app is dropped, the review with it, and the text stays.
  let saved = await draft(page);
  expect(saved.startedAt).toBe(1700000000000);
  const startedAt = saved.startedAt;
  expect(saved.appId).toBe("");
  expect(saved.sent).toBeNull();
  expect(saved.texts).toEqual({
    platform: "mac",
    summary: "Kept",
    what: "Kept what",
  });
  await radio(page, "laploupe", "app").check();
  await expect(input(page, "summary")).toHaveValue("Kept");
  await expect(radio(page, "mac")).toBeChecked();
  saved = await draft(page);
  expect(saved.appId).toBe("laploupe");
  expect(saved.submissionId).toBe("N".repeat(22));
  expect(saved.startedAt).toBe(startedAt);
  expect(saved.texts.what).toBe("Kept what");
  // Changing to another app starts afresh.
  await radio(page, "second", "app").check();
  await expect(input(page, "summary")).toHaveValue("");
  expect((await draft(page)).submissionId).not.toBe("N".repeat(22));
});

test("T8 保存できない環境で開いて100ms以内に打っても通知は1つだけで選択で消える", async ({
  page,
  context,
}) => {
  await context.addInitScript(
    "Storage.prototype.setItem = () => { throw new Error('disabled'); };",
  );
  await setup(context);
  await page.goto("/report/");
  // Type before the opening notice is filled in (it waits 100ms).
  await expect(input(page, "what")).toBeVisible();
  await input(page, "what").fill("typed at once");
  await expect(pick(page, "save-notice")).toHaveCount(1);
  await page.waitForTimeout(300);
  expect(
    await page.evaluate(`document.querySelectorAll("[id=save-notice]").length`),
  ).toBe(1);
  await expect(
    page.getByText("この環境では下書きを保存できません。"),
  ).toHaveCount(1);
  await radio(page, "mac").check();
  await expect(
    page.getByText("この環境では下書きを保存できません。"),
  ).toHaveCount(0);
  expect(
    await page.evaluate(`document.querySelectorAll("[id=save-notice]").length`),
  ).toBe(0);
});
