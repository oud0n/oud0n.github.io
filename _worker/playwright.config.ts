import { defineConfig } from "@playwright/test";
const base = process.env.REPORT_BASE_DIR;
if (!base)
  throw new Error(
    "Set REPORT_BASE_DIR to a checkout of the published site to compare against (3b9b0f3 for plan 13).",
  );
export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  timeout: 60000,
  use: {
    channel: "chrome",
    baseURL: "http://127.0.0.1:8765",
    trace: "off",
    locale: "ja-JP",
  },
  webServer: [
    {
      command: "python3 -m http.server 8765 --bind 127.0.0.1",
      cwd: "..",
      url: "http://127.0.0.1:8765",
      timeout: 30000,
    },
    {
      command:
        "wrangler dev --config e2e/wrangler.toml --local --ip 127.0.0.1 --port 8787 --persist-to .wrangler/e2e-" +
        process.pid,
      url: "http://127.0.0.1:8787/apps",
      timeout: 60000,
      env: { WRANGLER_SEND_METRICS: "false" },
    },
    {
      command: "python3 -m http.server 8766 --bind 127.0.0.1",
      cwd: base,
      url: "http://127.0.0.1:8766",
      timeout: 30000,
    },
  ],
});
