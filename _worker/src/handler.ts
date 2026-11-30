import { apps as defaultApps, type App } from "./apps";
import { csv, repoFor, SECOND_MS, type Env } from "./config";
import {
  type Clock,
  type Deadline,
  type Fetch,
  ServiceFailure,
  withDeadline,
} from "./external";
import { formatReport } from "./format";
import { GithubClient } from "./github";
import { ipHash, reportHash } from "./hash";
import { LEDGER_NAME, type LedgerPort, type FinishResult } from "./ledger";
import { failure, InvalidInput, success, type Result } from "./responses";
import { verifyTurnstile } from "./turnstile";
import { readJson, validateReport, validateSubmission } from "./validation";

interface Dependencies {
  fetcher: Fetch;
  now: Clock;
  deadline: Deadline;
  apps: readonly App[];
  ledger: (env: Env) => LedgerPort;
}
const defaults: Dependencies = {
  fetcher: (url, init) => fetch(url, init),
  now: () => Date.now(),
  deadline: withDeadline,
  apps: defaultApps,
  ledger: (env) => env.LEDGER.getByName(LEDGER_NAME),
};

function logFailure(result: Result): void {
  if (result.status >= 400) console.warn(result.body.reason, result.status);
}
function cors(
  request: Request,
  env: Env,
): { allowed: boolean; headers: Headers } {
  const origin = request.headers.get("Origin");
  const allowedOrigins = csv(env.ALLOWED_ORIGINS);
  const crossOriginAllowed = origin !== null && allowedOrigins.includes(origin);
  const sameOrigin =
    allowedOrigins.length === 0 && origin === new URL(request.url).origin;
  const headers = new Headers({
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  if (crossOriginAllowed) headers.set("Access-Control-Allow-Origin", origin);
  return {
    allowed: origin === null || crossOriginAllowed || sameOrigin,
    headers,
  };
}
function json(result: Result, headers: Headers): Response {
  logFailure(result);
  headers.set("Content-Type", "application/json; charset=utf-8");
  if (typeof result.body.retryAfterSeconds === "number")
    headers.set("Retry-After", String(result.body.retryAfterSeconds));
  return new Response(JSON.stringify(result.body), {
    status: result.status,
    headers,
  });
}
function serviceFailure(error: unknown): ServiceFailure {
  return error instanceof ServiceFailure
    ? error
    : new ServiceFailure("ledger_service", 503);
}

export function createHandler(overrides: Partial<Dependencies> = {}) {
  const deps = { ...defaults, ...overrides };
  // A deployment environment has its own Worker isolate. Cache only its completed tokens.
  let client: GithubClient | undefined;
  function github(env: Env): GithubClient {
    client ??= new GithubClient(env, deps.fetcher, deps.now, deps.deadline);
    return client;
  }
  async function preview(
    input: unknown,
    env: Env,
    ip: string,
  ): Promise<Result> {
    const report = validateReport(input, deps.apps);
    const formatted = formatReport(report);
    const hash = await reportHash(report.app.id, formatted);
    const key = await ipHash(env.IP_HASH_SECRET, ip);
    const wait = await env.PREVIEW_LIMITER.getByName(key).accept(deps.now());
    if (wait > 0)
      return failure(429, "ip_limit", "not_created", {
        retryAfterSeconds: wait,
      });
    return { status: 200, body: { ...formatted, hash } };
  }
  async function submit(input: unknown, env: Env, ip: string): Promise<Result> {
    const report = validateSubmission(input, deps.apps);
    // A negative value only means the device clock is ahead of ours.
    const elapsedMs = deps.now() - report.startedAt;
    if (report.honeypot !== "" || (elapsedMs >= 0 && elapsedMs < 3 * SECOND_MS))
      return failure(403, "forbidden");
    if (
      !(await verifyTurnstile(
        env,
        report.turnstileToken,
        ip,
        deps.fetcher,
        deps.deadline,
      ))
    )
      return failure(403, "forbidden");
    const formatted = formatReport(report);
    const hash = await reportHash(report.app.id, formatted);
    if (hash !== report.hash) return failure(409, "preview_changed");
    const repo = repoFor(env, report.app.id);
    const ipKey = await ipHash(env.IP_HASH_SECRET, ip);
    // A stub can stay broken after an exception, so take a new one per call.
    const ledger = () => deps.ledger(env);
    const begin = await ledger().begin(
      report.submissionId,
      hash,
      ipKey,
      deps.now(),
    );
    switch (begin.kind) {
      case "existing":
        return success("existing", begin.issue, begin.contentChanged);
      case "ip_limit":
        return failure(429, "ip_limit", "not_created", {
          retryAfterSeconds: begin.retryAfterSeconds,
        });
      case "daily_limit":
        return failure(429, "daily_limit");
      case "in_progress":
        return failure(409, "in_progress", "in_progress");
      case "unknown_exhausted":
        return failure(409, "unknown_exhausted", "unknown_exhausted");
    }

    let result: Result;
    let finish: FinishResult = { kind: "not_created" };
    const client = github(env);
    const retry = { used: false };
    try {
      let token = await client.token(repo);
      if (begin.kind === "reconcile") {
        const found = await client.reconcile(
          repo,
          report.submissionId,
          begin.entry.firstAt,
          token,
          retry,
        );
        token = found.token;
        if (found.issue) {
          finish = {
            kind: "created",
            issue: found.issue,
            hash: begin.entry.hash,
          };
          result = success("existing", found.issue, begin.entry.hash !== hash);
          return await finalize(
            result,
            finish,
            ledger,
            report.submissionId,
            begin.entry.updatedAt,
            ipKey,
          );
        }
        if (
          !(await ledger().moveDay(
            report.submissionId,
            begin.entry.updatedAt,
            deps.now(),
          ))
        ) {
          return await finalize(
            failure(429, "daily_limit", "unknown"),
            finish,
            ledger,
            report.submissionId,
            begin.entry.updatedAt,
            ipKey,
          );
        }
      }
      const issue = await client.create(
        repo,
        formatted,
        report.app.labels,
        token,
        retry,
      );
      finish = { kind: "created", issue, hash };
      result = success("created", issue);
    } catch (error) {
      const service = serviceFailure(error);
      finish = { kind: service.status === 504 ? "unknown" : "not_created" };
      result = failure(
        service.status,
        service.kind,
        finish.kind === "unknown" || begin.kind === "reconcile"
          ? "unknown"
          : "not_created",
      );
    }
    return await finalize(
      result,
      finish,
      ledger,
      report.submissionId,
      begin.entry.updatedAt,
      ipKey,
    );
  }

  async function finalize(
    result: Result,
    finish: FinishResult,
    ledger: () => LedgerPort,
    id: string,
    generation: number,
    ipKey: string,
  ): Promise<Result> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await ledger().finish(id, generation, ipKey, finish, deps.now());
        return result;
      } catch {
        console.warn("ledger_finish", 503);
      }
    }
    if (finish.kind === "created") return result;
    return failure(
      finish.kind === "unknown" ? 504 : 503,
      "ledger_finish",
      "unknown",
    );
  }

  return async function handle(request: Request, env: Env): Promise<Response> {
    const { allowed, headers } = cors(request, env);
    try {
      if (!allowed) return json(failure(403, "forbidden"), headers);
      const path = new URL(request.url).pathname;
      if (!["/apps", "/preview", "/reports"].includes(path))
        return json(failure(404, "not_found"), headers);
      if (request.method === "OPTIONS")
        return new Response(null, { status: 204, headers });
      if (request.method !== (path === "/apps" ? "GET" : "POST"))
        return json(failure(405, "method_not_allowed"), headers);
      if (path === "/apps") {
        const apps = deps.apps.map((app) => ({
          id: app.id,
          name: app.name,
          questions: app.questions,
          issuesUrl: `https://github.com/${repoFor(env, app.id)}/issues`,
        }));
        return json(
          {
            status: 200,
            body: { apps, turnstileSitekey: env.TURNSTILE_SITEKEY },
          },
          headers,
        );
      }
      const input = await readJson(request);
      const ip = request.headers.get("CF-Connecting-IP") ?? "";
      if (!ip) return json(failure(503, "missing_ip", "unknown"), headers);
      return json(
        await (path === "/preview"
          ? preview(input, env, ip)
          : submit(input, env, ip)),
        headers,
      );
    } catch (error) {
      if (error instanceof InvalidInput) return json(error.result, headers);
      const service = serviceFailure(error);
      return json(failure(service.status, service.kind, "unknown"), headers);
    }
  };
}
