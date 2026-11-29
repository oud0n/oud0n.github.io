import { expect, test } from "vitest";
import config from "../wrangler.toml?raw";

test("T7 本番設定は許可するOriginとTurnstile hostnameが本番だけ", () => {
  const production = config
    .split("[env.production.vars]")[1]
    .split("[env.production.durable_objects]")[0];
  expect(production).toContain('ALLOWED_ORIGINS = "https://oud0n.github.io"');
  expect(production).toContain('TURNSTILE_HOSTNAMES = "oud0n.github.io"');
  expect(production).toContain('REPO_LAPLOUPE = "oud0n/laploupe"');
  expect(production).not.toContain("127.0.0.1");
  expect(production).not.toContain("workers.dev");
  expect(production).not.toContain("report-intake-test");
});
