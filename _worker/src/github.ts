import { MINUTE_MS, SECOND_MS, type Settings } from "./config";
import {
  type Clock,
  type Deadline,
  type Fetch,
  ServiceFailure,
} from "./external";
import { hasMarker, type Formatted } from "./format";
import type { Issue } from "./responses";
import { isRecord } from "./validation";

const API = "https://api.github.com";
const API_VERSION = "2022-11-28";
const encoder = new TextEncoder();
const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const encode = (value: unknown) =>
  base64url(encoder.encode(JSON.stringify(value)));

export async function signJwt(
  settings: Settings,
  now: number,
): Promise<string> {
  const seconds = Math.floor(now / SECOND_MS);
  const jwt = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: seconds - 60, exp: seconds + 9 * 60, iss: settings.GITHUB_APP_CLIENT_ID })}`;
  const pem = settings.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, "\n").replace(
    /-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g,
    "",
  );
  const key = await crypto.subtle.importKey(
    "pkcs8",
    Uint8Array.from(atob(pem), (char) => char.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    encoder.encode(jwt),
  );
  return `${jwt}.${base64url(new Uint8Array(signature))}`;
}
interface Token {
  value: string;
  expiresAt: number;
}
interface GithubResponse {
  response: Response;
  data: unknown;
}
function headers(token: string): HeadersInit {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": API_VERSION,
    "User-Agent": "oud0n-report-intake",
    "Content-Type": "application/json",
  };
}
function issueFrom(value: unknown): Issue | undefined {
  if (
    !isRecord(value) ||
    typeof value.number !== "number" ||
    !Number.isSafeInteger(value.number) ||
    value.number < 1 ||
    typeof value.html_url !== "string"
  )
    return undefined;
  return { receiptNumber: value.number, issueUrl: value.html_url };
}

export class GithubClient {
  private readonly tokens = new Map<string, Token>();
  constructor(
    private readonly settings: Settings,
    private readonly fetcher: Fetch,
    private readonly now: Clock,
    private readonly deadline: Deadline,
  ) {}

  private async requestToken(repo: string): Promise<Token> {
    try {
      return await this.deadline(5 * SECOND_MS, async (signal) => {
        const jwt = await signJwt(this.settings, this.now());
        const response = await this.fetcher(
          `${API}/app/installations/${encodeURIComponent(this.settings.GITHUB_APP_INSTALLATION_ID)}/access_tokens`,
          {
            method: "POST",
            headers: headers(jwt),
            signal,
            redirect: "manual",
            body: JSON.stringify({
              repositories: [repo.split("/")[1]],
              permissions: { issues: "write" },
            }),
          },
        );
        if (!response.ok) throw new Error("token_status");
        const data: unknown = await response.json();
        if (
          !isRecord(data) ||
          typeof data.token !== "string" ||
          typeof data.expires_at !== "string"
        )
          throw new Error("token_response");
        const expiresAt = Date.parse(data.expires_at);
        if (!Number.isFinite(expiresAt) || expiresAt <= this.now())
          throw new Error("token_expiry");
        return { value: data.token, expiresAt };
      });
    } catch {
      throw new ServiceFailure("github_token", 503);
    }
  }
  async token(repo: string, rejected?: string): Promise<string> {
    let previous = this.tokens.get(repo);
    if (rejected && previous?.value === rejected) {
      this.tokens.delete(repo);
      previous = undefined;
    }
    if (previous && previous.expiresAt - 5 * MINUTE_MS > this.now())
      return previous.value;
    // Only completed tokens are shared across requests, not request-bound I/O promises.
    const fresh = await this.requestToken(repo);
    this.tokens.set(repo, fresh);
    return fresh.value;
  }
  private async call(
    url: string,
    token: string,
    init: RequestInit,
    signal: AbortSignal,
  ): Promise<GithubResponse> {
    const response = await this.fetcher(url, {
      ...init,
      headers: headers(token),
      signal,
      redirect: "manual",
    });
    let data: unknown;
    if (response.ok) data = await response.json();
    else if (response.status === 403) {
      try {
        data = await response.json();
      } catch {
        // An empty or non-JSON 403 is still a known rejection.
        data = undefined;
      }
    }
    return { response, data };
  }

  private status(result: GithubResponse, creating: boolean): never {
    const { response, data } = result;
    const secondaryLimit =
      isRecord(data) &&
      typeof data.message === "string" &&
      /secondary rate limit/i.test(data.message);
    if (creating && response.status >= 500)
      throw new ServiceFailure("github_create", 504);
    if (
      !creating ||
      response.status === 429 ||
      (response.status === 403 &&
        (response.headers.has("Retry-After") ||
          response.headers.get("X-RateLimit-Remaining") === "0" ||
          secondaryLimit))
    )
      throw new ServiceFailure(
        creating ? "github_rate_limit" : "github_list",
        503,
      );
    throw new ServiceFailure("github_create", 502);
  }
  async reconcile(
    repo: string,
    id: string,
    firstAt: number,
    initialToken: string,
    retry: { used: boolean },
  ): Promise<{ issue?: Issue; token: string }> {
    let token = initialToken;
    const url = new URL(`${API}/repos/${repo}/issues`);
    url.search = new URLSearchParams({
      state: "all",
      labels: "via-intake",
      since: new Date(firstAt - MINUTE_MS).toISOString(),
      per_page: "100",
    }).toString();
    let next: string | undefined = url.href;
    let found: Issue | undefined;
    let pages = 0;
    let remainingMs = 10 * SECOND_MS;
    try {
      // A token refresh has its own five-second budget. List requests share
      // the ten-second budget, even when a 401 interrupts pagination.
      for (;;) {
        if (remainingMs <= 0) throw new Error("list_timeout");
        const startedAt = this.now();
        const needsRefresh = await this.deadline(
          remainingMs,
          async (signal) => {
            while (next && !found && pages < 10) {
              const result = await this.call(
                next,
                token,
                { method: "GET" },
                signal,
              );
              if (result.response.status === 401 && !retry.used) return true;
              if (!result.response.ok) this.status(result, false);
              if (!Array.isArray(result.data)) throw new Error("list_shape");
              for (const item of result.data as unknown[]) {
                if (
                  isRecord(item) &&
                  !("pull_request" in item) &&
                  typeof item.body === "string" &&
                  hasMarker(item.body, id)
                ) {
                  found = issueFrom(item);
                  if (!found) throw new Error("list_issue_shape");
                  break;
                }
              }
              pages++;
              next = nextPage(result.response.headers.get("Link"), url);
              if (signal.aborted) throw new Error("list_timeout");
            }
            if (next && !found) throw new Error("list_limit");
            return false;
          },
        );
        if (!needsRefresh) return { issue: found, token };
        remainingMs -= Math.max(0, this.now() - startedAt);
        retry.used = true;
        token = await this.token(repo, token);
      }
    } catch {
      throw new ServiceFailure("github_list", 503);
    }
  }
  async create(
    repo: string,
    formatted: Formatted,
    labels: readonly string[],
    initialToken: string,
    retry: { used: boolean },
  ): Promise<Issue> {
    let token = initialToken;
    let remainingMs = 10 * SECOND_MS;
    try {
      for (;;) {
        if (remainingMs <= 0) throw new ServiceFailure("github_create", 502);
        const startedAt = this.now();
        const result = await this.deadline(remainingMs, (signal) =>
          this.call(
            `${API}/repos/${repo}/issues`,
            token,
            { method: "POST", body: JSON.stringify({ ...formatted, labels }) },
            signal,
          ),
        );
        if (result.response.status === 401 && !retry.used) {
          remainingMs -= Math.max(0, this.now() - startedAt);
          retry.used = true;
          token = await this.token(repo, token);
          continue;
        }
        if (!result.response.ok) this.status(result, true);
        const issue = issueFrom(result.data);
        if (!issue) throw new Error("create_response");
        return issue;
      }
    } catch (error) {
      if (error instanceof ServiceFailure) throw error;
      throw new ServiceFailure("github_create_unknown", 504);
    }
  }
}

function nextPage(link: string | null, first: URL): string | undefined {
  if (!link) return undefined;
  for (const part of link.split(",")) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (!match) continue;
    const next = new URL(match[1]);
    // Never send an installation token to a different origin or endpoint.
    const isRepositoryIssues = /^\/repositories\/\d+\/issues$/.test(
      next.pathname,
    );
    if (
      next.origin !== first.origin ||
      (next.pathname !== first.pathname && !isRepositoryIssues)
    )
      throw new Error("list_link");
    return next.href;
  }
  return undefined;
}
