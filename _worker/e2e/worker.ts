import { createHandler } from "../src/handler";
import type { Env } from "../src/config";
import type { Fetch } from "../src/external";

import { ipHash } from "../src/hash";
import { IntakeLedger as Ledger } from "../src/ledger";
import { PreviewLimiter as Limiter } from "../src/preview-limiter";

export class IntakeLedger extends Ledger {
  async keys(): Promise<string[]> {
    return [...(await this.ctx.storage.list()).keys()];
  }
}
export class PreviewLimiter extends Limiter {
  async keys(): Promise<string[]> {
    return [...(await this.ctx.storage.list()).keys()];
  }
}

let offset = 0;
let sequence = 0;
let failAfterCreate = false;
const issues: {
  number: number;
  html_url: string;
  title: string;
  body: string;
}[] = [];
const now = () => Date.now() + offset;
const clientIp = () => "192.0.2." + ((sequence % 250) + 1);
const fetcher: Fetch = async (url, init) => {
  const address = new URL(url);
  // The runtime rejects options it does not support, as the real fetch would.
  new Request(url, init);
  if (address.hostname === "challenges.cloudflare.com")
    return Response.json({
      success: true,
      hostname: "127.0.0.1",
      action: "report",
    });
  if (address.hostname !== "api.github.com")
    throw new Error("Unexpected mock destination");
  if (address.pathname.endsWith("/access_tokens"))
    return Response.json({
      token: "mock-token",
      expires_at: new Date(now() + 3600000).toISOString(),
    });
  if (address.pathname.endsWith("/issues") && init.method === "GET")
    return Response.json(issues);
  if (address.pathname.endsWith("/issues") && init.method === "POST") {
    const report = JSON.parse(String(init.body)) as {
      title: string;
      body: string;
    };
    const number = issues.length + 1;
    const issue = {
      ...report,
      number,
      html_url: "https://github.com/oud0n/report-intake-test/issues/" + number,
    };
    issues.push(issue);
    if (failAfterCreate) {
      failAfterCreate = false;
      return new Response(null, { status: 503 });
    }
    return Response.json(issue, { status: 201 });
  }
  throw new Error("Unexpected mock operation");
};
async function privateKey(): Promise<string> {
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
  if (!("privateKey" in pair)) throw new Error("Expected RSA key pair");
  return (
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
    "\n-----END PRIVATE KEY-----"
  );
}
let key = "";
let handler = createHandler({
  fetcher,
  now,
  ledger: (env) => env.LEDGER.getByName("e2e-" + sequence),
});
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/__e2e/issues") return Response.json(issues);
    if (path === "/__e2e/reset" && request.method === "POST") {
      issues.length = 0;
      offset = 5000;
      failAfterCreate = false;
      sequence++;
      handler = createHandler({
        fetcher,
        now,
        ledger: (e) => e.LEDGER.getByName("e2e-" + sequence),
      });
      return Response.json({ ok: true });
    }
    if (path === "/__e2e/advance" && request.method === "POST") {
      const { ms } = await request.json<{ ms: number }>();
      offset += ms;
      return Response.json({ ok: true });
    }
    if (path === "/__e2e/fail-after-create" && request.method === "POST") {
      failAfterCreate = true;
      return Response.json({ ok: true });
    }
    if (path === "/__e2e/keys") {
      const ledger = env.LEDGER.getByName(
        "e2e-" + sequence,
      ) as unknown as DurableObjectStub<IntakeLedger>;
      const preview = env.PREVIEW_LIMITER.getByName(
        await ipHash("mock-ip-key", clientIp()),
      ) as unknown as DurableObjectStub<PreviewLimiter>;
      return Response.json({
        ledger: await ledger.keys(),
        preview: await preview.keys(),
      });
    }
    if (!key) key = await privateKey();
    const headers = new Headers(request.headers);
    headers.set("CF-Connecting-IP", clientIp());
    return handler(new Request(request, { headers }), {
      ...env,
      GITHUB_APP_PRIVATE_KEY: key,
      GITHUB_APP_CLIENT_ID: "mock-client",
      GITHUB_APP_INSTALLATION_ID: "123",
      TURNSTILE_SECRET: "mock-secret",
      IP_HASH_SECRET: "mock-ip-key",
    });
  },
} satisfies ExportedHandler<Env>;
