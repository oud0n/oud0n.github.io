import { test, expect } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { apps } from "../src/apps";

const baseline = [
  "/",
  "/apps/laploupe/",
  "/apps/meishitrace/",
  "/meishitrace/",
  "/meishitrace/privacy.html",
  "/mtport/",
  "/mtport/privacy.html",
  "/phonotheque/",
  "/phonotheque/privacy.html",
  "/googledd64e86c3507b45a.html",
];
const modes = ["light", "dark"] as const;
const widths = [390, 1280];
const artifactDirectory =
  process.env.REPORT_ARTIFACT_DIR ?? "test-results/screens";
function rgb(color: string): number[] {
  const values = color.match(/[\d.]+/g)?.map(Number);
  if (!values || values.length < 3)
    throw new Error("Invalid computed color: " + color);
  return values.slice(0, 3);
}
function luminance(color: string) {
  const [r, g, b] = rgb(color).map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string) {
  const l = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (l[0] + 0.05) / (l[1] + 0.05);
}
for (const scheme of modes)
  for (const width of widths) {
    test(
      "T11 受付画面 " +
        width +
        " " +
        scheme +
        " コントラスト・44px・フォーカス",
      async ({ page, context }, info) => {
        await context.route("**/*", async (route) => {
          const url = new URL(route.request().url());
          if (url.hostname === "challenges.cloudflare.com") {
            await route.fulfill({
              contentType: "application/javascript",
              body: 'window.turnstile={render(node,options){const b=document.createElement("button");b.textContent="Mock verification";b.onclick=()=>options.callback("mock-token");node.append(b);return "mock";},reset(){},remove(){}};',
            });
            return;
          }
          if (url.hostname !== "127.0.0.1") {
            await route.abort();
            return;
          }
          if (url.port === "8787") {
            const corsHeaders = {
              "Access-Control-Allow-Origin": "http://127.0.0.1:8765",
              "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
              "Access-Control-Allow-Headers": "Content-Type",
            };
            if (route.request().method() === "OPTIONS") {
              await route.fulfill({ status: 204, headers: corsHeaders });
              return;
            }
            await route.fulfill({
              json:
                url.pathname === "/preview"
                  ? {
                      title: "[不具合 / Bug] Example",
                      body: "Example report",
                      hash: "a".repeat(64),
                    }
                  : url.pathname === "/reports"
                    ? {
                        outcome: "created",
                        receiptNumber: 1,
                        issueUrl:
                          "https://github.com/oud0n/report-intake-test/issues/1",
                      }
                    : {
                        apps: apps.map((a) => ({
                          id: a.id,
                          name: a.name,
                          questions: a.questions,
                          issuesUrl:
                            "https://github.com/oud0n/report-intake-test/issues",
                        })),
                        turnstileSitekey: "mock",
                      },
              headers: corsHeaders,
            });
            return;
          }
          await route.continue();
        });
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme: scheme });
        await page.goto("/report/");
        await expect(page.locator("#choice-mac")).toBeVisible();
        for (const button of await page.getByRole("button").all()) {
          const size = await button.boundingBox();
          expect(size?.height).toBeGreaterThanOrEqual(44);
          expect(size?.width).toBeGreaterThanOrEqual(44);
        }
        await page.keyboard.press("Tab");
        await page.keyboard.press("Shift+Tab");
        await expect(page.locator("#choice-mac")).toBeFocused();
        const colors = await page.evaluate<Record<string, string>>(`(() => {
      const body=getComputedStyle(document.body);
      const surface=getComputedStyle(document.querySelector(".report-question"));
      const warning=getComputedStyle(document.querySelector(".report-notice"));
      const primary=getComputedStyle(document.querySelector("button[aria-pressed=true]"));
      const normal=getComputedStyle(document.querySelector("#choice-mac"));
      const focus=getComputedStyle(document.activeElement);
      const probe=document.createElement("span"); document.body.append(probe);
      probe.className="report-success";const success=getComputedStyle(probe).color;
      probe.className="report-error";const danger=getComputedStyle(probe).color;
      probe.remove();
      return {success,danger,background:body.backgroundColor,text:body.color,surface:surface.backgroundColor,surfaceText:surface.color,warning:warning.color,warningBackground:warning.backgroundColor,onAccent:primary.color,accent:primary.backgroundColor,buttonText:normal.color,buttonBg:normal.backgroundColor,border:normal.borderTopColor,focus:focus.outlineColor,focusWidth:focus.outlineWidth,focusStyle:focus.outlineStyle,secondary: getComputedStyle(document.querySelector("#page-kind")).color};
    })()`);
        for (const [fg, bg] of [
          ["text", "background"],
          ["surfaceText", "surface"],
          ["warning", "warningBackground"],
          ["onAccent", "accent"],
          ["buttonText", "buttonBg"],
          ["secondary", "background"],
          ["success", "background"],
          ["success", "surface"],
          ["danger", "background"],
          ["danger", "surface"],
        ])
          expect(
            contrast(colors[fg], colors[bg]),
            fg + " on " + bg,
          ).toBeGreaterThanOrEqual(4.5);
        for (const [fg, bg] of [
          ["border", "background"],
          ["border", "surface"],
          ["focus", "background"],
          ["focus", "surface"],
        ])
          expect(
            contrast(colors[fg], colors[bg]),
            fg + " on " + bg,
          ).toBeGreaterThanOrEqual(3);
        expect(parseFloat(colors.focusWidth)).toBeGreaterThanOrEqual(2);
        expect(colors.focusStyle).toBe("solid");
        expect(
          await page.evaluate<boolean>(
            "document.documentElement.scrollWidth <= innerWidth",
          ),
        ).toBe(true);
        async function screenshot(stage: string, target = page) {
          const name = "report-" + width + "-" + scheme + "-" + stage + ".png";
          const image = await target.screenshot({ fullPage: true });
          try {
            await mkdir(artifactDirectory, { recursive: true });
            await writeFile(join(artifactDirectory, name), image);
          } catch {
            const fallback = info.outputPath(name);
            await mkdir(dirname(fallback), { recursive: true });
            await writeFile(fallback, image);
          }
        }
        await screenshot("chat");
        await page.locator(".report-notice summary").focus();
        await page.keyboard.press("Enter");
        const details = await page.evaluate<
          Record<string, string> & { height: number }
        >(`(() => {
          const node = document.querySelector(".report-notice summary");
          const style = getComputedStyle(node);
          const box = getComputedStyle(node.closest(".report-notice"));
          return { height: node.getBoundingClientRect().height, text: style.color, outline: style.outlineColor, outlineStyle: style.outlineStyle, background: box.backgroundColor };
        })()`);
        expect(details.height).toBeGreaterThanOrEqual(44);
        expect(details.outlineStyle).toBe("solid");
        expect(
          contrast(details.outline, details.background),
        ).toBeGreaterThanOrEqual(3);
        expect(
          contrast(details.text, details.background),
        ).toBeGreaterThanOrEqual(4.5);
        await page.keyboard.press("Enter");
        async function checkStates(target = page) {
          const found = await target.evaluate<
            { name: string; fg: string; bg: string; min: number }[]
          >(`(() => {
            const background = (node) => {
              for (let n = node; n; n = n.parentElement) {
                const c = getComputedStyle(n).backgroundColor;
                if (!/rgba\\(.*, 0\\)/.test(c)) return c;
              }
            };
            const out = [];
            for (const selector of [".report-question", ".report-answer p", ".report-answer button", "button.primary:enabled", ".report-error", ".report-preview", ".report-checkbox", ".report-reference"])
              for (const node of document.querySelectorAll(selector))
                out.push({ name: selector, fg: getComputedStyle(node).color, bg: background(node), min: 4.5 });
            for (const selector of [".report-input", ".report-answer", ".report-preview"])
              for (const node of document.querySelectorAll(selector))
                for (const outside of [background(node), background(node.parentElement)])
                  out.push({ name: selector + " border", fg: getComputedStyle(node).borderTopColor, bg: outside, min: 3 });
            return out;
          })()`);
          expect(found.length).toBeGreaterThan(0);
          for (const pair of found)
            expect(
              contrast(pair.fg, pair.bg),
              pair.name,
            ).toBeGreaterThanOrEqual(pair.min);
        }
        const second = await context.newPage();
        await second.emulateMedia({ colorScheme: scheme });
        await second.setViewportSize({ width, height: 900 });
        await second.goto("/report/");
        await expect(second.locator("#reopen")).toBeVisible();
        await checkStates(second);
        const reopen = await second.locator("#reopen").boundingBox();
        expect(reopen?.height).toBeGreaterThanOrEqual(44);
        await screenshot("other-tab", second);
        await second.close();
        await page.locator("#choice-mac").click();
        for (const v of ["macOS", "Example", "Observed", "Steps"]) {
          await page.locator("#answer").fill(v);
          const input = await page.locator("#answer").boundingBox();
          expect(input?.height).toBeGreaterThanOrEqual(44);
          await checkStates();
          if (v === "macOS") {
            await page.locator("#answer").fill("x".repeat(3000));
            await expect(
              page.locator("#answer-count.report-error"),
            ).toBeVisible();
            await checkStates();
            await screenshot("over-limit");
            await page.locator("#answer").fill(v);
          }
          await page.locator("#next").click();
        }
        await page.locator("#skip").click();
        await page.locator("#skip").click();
        await page.locator("#skip").click();
        await page.locator("#skip").click();
        await expect(page.locator("#preview-title")).toBeVisible();
        await page.locator("#consent").check();
        await page.getByRole("button", { name: "Mock verification" }).click();
        await expect(page.locator("#submit")).toBeEnabled();
        for (const button of await page.getByRole("button").all()) {
          const size = await button.boundingBox();
          expect(size?.height).toBeGreaterThanOrEqual(44);
          expect(size?.width).toBeGreaterThanOrEqual(44);
        }
        expect(
          await page.evaluate<boolean>(
            "document.documentElement.scrollWidth <= innerWidth",
          ),
        ).toBe(true);
        await screenshot("preview");
        await checkStates();
        const corsHeaders = {
          "Access-Control-Allow-Origin": "http://127.0.0.1:8765",
        };
        await page.route("http://127.0.0.1:8787/reports", async (route) => {
          if (route.request().method() === "OPTIONS") await route.fallback();
          else
            await route.fulfill({
              status: 504,
              json: { outcome: "unknown", reason: "github_create" },
              headers: corsHeaders,
            });
        });
        await page.locator("#submit").click();
        await expect(page.locator("#new-report")).toBeVisible();
        await checkStates();
        await screenshot("unknown");
        await page.unroute("http://127.0.0.1:8787/reports");
        await page.locator("#consent").check();
        await page.getByRole("button", { name: "Mock verification" }).click();
        await page.locator("#submit").click();
        await expect(page.locator(".report-success")).toBeVisible();
        await screenshot("success");
      },
    );
    for (const path of baseline)
      test(
        "T11 既存画素一致 " + path + " " + width + " " + scheme,
        async ({ page, context }) => {
          await context.route("**/*", async (route) => {
            if (new URL(route.request().url()).hostname === "127.0.0.1")
              await route.continue();
            else await route.abort();
          });
          await page.setViewportSize({ width, height: 900 });
          await page.emulateMedia({ colorScheme: scheme });
          const current = await page.goto("http://127.0.0.1:8765" + path);
          expect(current?.ok()).toBeTruthy();
          await page.evaluate("document.fonts.ready");
          const actual = await page.screenshot({ fullPage: true });
          const old = await page.goto("http://127.0.0.1:8766" + path);
          expect(old?.ok()).toBeTruthy();
          await page.evaluate("document.fonts.ready");
          const expected = await page.screenshot({ fullPage: true });
          const compare = await page.evaluate<{
            sameSize: boolean;
            different: number;
          }>(`(async()=> {
      async function pixels(url) {
        const img=new Image(); img.src=url; await img.decode();
        const canvas=document.createElement("canvas");canvas.width=img.width;canvas.height=img.height;
        const ctx=canvas.getContext("2d");ctx.drawImage(img,0,0);return {w:img.width,h:img.height,data:ctx.getImageData(0,0,img.width,img.height).data};
      }
      const a=await pixels("data:image/png;base64,${actual.toString("base64")}"),b=await pixels("data:image/png;base64,${expected.toString("base64")}");
      const sameSize=a.w===b.w&&a.h===b.h;let different=0;if(sameSize){for(let i=0;i<a.data.length;i+=4){if(a.data[i]!==b.data[i]||a.data[i+1]!==b.data[i+1]||a.data[i+2]!==b.data[i+2]||a.data[i+3]!==b.data[i+3])different++;}}
      return {sameSize,different};
    })()`);
          expect(compare.sameSize).toBe(true);
          expect(compare.different).toBe(0);
        },
      );
  }
