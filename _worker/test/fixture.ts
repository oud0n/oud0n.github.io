import { env } from "cloudflare:workers";
import { beforeAll, expect } from "vitest";
import { apps, type App } from "../src/apps";
import { DAY_MS, MINUTE_MS, type Env } from "../src/config";
import type { Deadline, Fetch } from "../src/external";
import { createHandler } from "../src/handler";
import { formatReport } from "../src/format";
import { reportHash } from "../src/hash";
import { validateReport } from "../src/validation";
import type { LedgerPort } from "../src/ledger";

let privateKey: string;
export let publicKey: CryptoKey;
beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  if (!("publicKey" in pair)) throw new Error("Expected RSA key pair");
  publicKey = pair.publicKey;
  privateKey =
    "-----BEGIN PRIVATE KEY-----\n" +
    btoa(
      String.fromCharCode(
        ...new Uint8Array(
          (await crypto.subtle.exportKey(
            "pkcs8",
            pair.privateKey,
          )) as ArrayBuffer,
        ),
      ),
    ) +
    "\n-----END PRIVATE KEY-----";
});
let fixtureNumber = 0;
export interface Payload {
  appId: string;
  submissionId: string;
  answers: Record<string, string>;
  consent: boolean;
  honeypot: string;
  startedAt: number;
  turnstileToken: string;
  hash: string;
}
export const standardAnswers = {
  platform: "mac",
  version: "LapLoupe 2.0, macOS 27.2",
  summary: "Report summary",
  what: "Observed behavior",
};
// A fictitious app with an optional question; production has none.
export const optionalApp: App = {
  id: "laploupe",
  name: "LapLoupe",
  titlePrefix: "[不具合 / Bug]",
  labels: ["via-intake"],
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
export const issue = (number = 1, repo = "report-intake-test") => ({
  number,
  html_url: `https://github.com/oud0n/${repo}/issues/${number}`,
});
export function makeFixture(
  options: {
    apps?: readonly App[];
    settings?: Partial<Env> & Record<string, unknown>;
    ledger?: (ledger: LedgerPort) => LedgerPort;
    deadline?: Deadline;
  } = {},
) {
  const number = ++fixtureNumber;
  const base = env as unknown as Env;
  const settings = {
    ...base,
    LEDGER: base.LEDGER,
    PREVIEW_LIMITER: base.PREVIEW_LIMITER,
    REPORT_MINUTE_LIMIT: "1",
    REPORT_HOUR_LIMIT: "5",
    PREVIEW_MINUTE_LIMIT: "10",
    DAILY_LIMIT: "30",
    RECONCILE_LIMIT: "3",
    REPO_LAPLOUPE: "oud0n/report-intake-test",
    ALLOWED_ORIGINS: "https://oud0n.github.io",
    TURNSTILE_HOSTNAMES: "oud0n.github.io",
    TURNSTILE_SITEKEY: "dummy-sitekey",
    TURNSTILE_SECRET: "1x0000000000000000000000000000000AA",
    GITHUB_APP_CLIENT_ID: "test-client",
    GITHUB_APP_INSTALLATION_ID: "123",
    GITHUB_APP_PRIVATE_KEY: privateKey,
    IP_HASH_SECRET: "test-ip-hash",
    ...options.settings,
  } satisfies Env;
  const applications = options.apps ?? apps;
  let now =
    Math.floor((Date.now() + DAY_MS * 3) / DAY_MS) * DAY_MS +
    10 * 60 * MINUTE_MS;
  let sequence = 0;
  const stub = settings.LEDGER.getByName(`test-${number}`);
  const ip = (index = 1) =>
    `2001:db8:${number.toString(16)}::${index.toString(16)}`;
  const calls: { url: URL; init: RequestInit }[] = [];
  const created: { title: string; body: string; labels: string[] }[] = [];
  const mock: {
    turnstile: () => Response | Promise<Response>;
    token: () => Response | Promise<Response>;
    list: (url: URL) => Response | Promise<Response>;
    create: (url: URL) => Response | Promise<Response>;
  } = {
    turnstile: () =>
      Response.json({
        success: true,
        hostname: "oud0n.github.io",
        action: "report",
      }),
    token: () =>
      Response.json({
        token: `test-token-${calls.filter((c) => c.url.pathname.endsWith("access_tokens")).length}`,
        expires_at: new Date(now + 60 * MINUTE_MS).toISOString(),
      }),
    list: () => Response.json([]),
    create: (url) =>
      Response.json(issue(created.length, url.pathname.split("/")[3]), {
        status: 201,
      }),
  };
  const fetcher: Fetch = async (url, init) => {
    const parsed = new URL(url);
    // The runtime rejects options it does not support, as the real fetch would.
    new Request(url, init);
    calls.push({ url: parsed, init });
    if (parsed.hostname === "challenges.cloudflare.com")
      return mock.turnstile();
    if (parsed.hostname !== "api.github.com")
      throw new Error("unexpected_mock_destination");
    if (parsed.pathname.endsWith("access_tokens")) return mock.token();
    if (init.method === "GET") return mock.list(parsed);
    created.push(JSON.parse(String(init.body)) as (typeof created)[number]);
    return mock.create(parsed);
  };
  const handle = createHandler({
    apps: applications,
    fetcher,
    now: () => now,
    ledger: () => {
      const fresh = settings.LEDGER.getByName(`test-${number}`);
      return options.ledger ? options.ledger(fresh) : fresh;
    },
    ...(options.deadline ? { deadline: options.deadline } : {}),
  });
  async function payload(overrides: Partial<Payload> = {}): Promise<Payload> {
    const result = {
      appId: "laploupe",
      submissionId:
        String(number).padStart(5, "0") + String(++sequence).padStart(17, "0"),
      answers: { ...standardAnswers },
      consent: true,
      honeypot: "",
      startedAt: now - 3000,
      turnstileToken: "local-test-response",
      hash: "",
      ...overrides,
    };
    result.hash =
      overrides.hash ??
      (await reportHash(
        result.appId,
        formatReport(validateReport(result, applications)),
      ));
    return result;
  }
  function request(
    path: string,
    body?: unknown,
    init: {
      method?: string;
      ip?: string;
      origin?: string;
      contentType?: string;
      raw?: string;
    } = {},
  ): Promise<Response> {
    const method =
      init.method ??
      (body === undefined && init.raw === undefined ? "GET" : "POST");
    const headers = new Headers({
      "CF-Connecting-IP": init.ip ?? ip(),
      Origin: init.origin ?? "https://oud0n.github.io",
    });
    if (body !== undefined || init.raw !== undefined)
      headers.set("Content-Type", init.contentType ?? "application/json");
    return handle(
      new Request(`https://worker.example${path}`, {
        method,
        headers,
        body:
          init.raw ?? (body === undefined ? undefined : JSON.stringify(body)),
      }),
      settings,
    );
  }
  const send = (body: unknown, source = ip()) =>
    request("/reports", body, { ip: source });
  return {
    settings,
    stub,
    calls,
    created,
    mock,
    payload,
    send,
    request,
    ip,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    setTime: (ms: number) => {
      now = ms;
    },
    githubCalls: () =>
      calls.filter((c) => c.url.hostname === "api.github.com").length,
  };
}
export async function assertResult(
  response: Response,
  status: number,
  outcome: string,
): Promise<Record<string, unknown>> {
  expect(response.status).toBe(status);
  const body = await response.json<Record<string, unknown>>();
  expect(body.outcome).toBe(outcome);
  return body;
}
