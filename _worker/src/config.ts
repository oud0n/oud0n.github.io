import type { IntakeLedger } from "./ledger";
import type { PreviewLimiter } from "./preview-limiter";

export interface Settings {
  REPO_LAPLOUPE: string;
  ALLOWED_ORIGINS: string;
  TURNSTILE_HOSTNAMES: string;
  TURNSTILE_SITEKEY: string;
  TURNSTILE_SECRET: string;
  IP_HASH_SECRET: string;
  GITHUB_APP_CLIENT_ID: string;
  GITHUB_APP_INSTALLATION_ID: string;
  GITHUB_APP_PRIVATE_KEY: string;
  REPORT_MINUTE_LIMIT: string;
  REPORT_HOUR_LIMIT: string;
  PREVIEW_MINUTE_LIMIT: string;
  DAILY_LIMIT: string;
  RECONCILE_LIMIT: string;
}
export interface Env extends Settings {
  LEDGER: DurableObjectNamespace<IntakeLedger>;
  PREVIEW_LIMITER: DurableObjectNamespace<PreviewLimiter>;
}
export const SECOND_MS = 1_000;
export const MINUTE_MS = 60 * SECOND_MS;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
export const REPORT_RETENTION_MS = 30 * DAY_MS;

export function threshold(value: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1)
    throw new Error("invalid_threshold");
  return number;
}
export function csv(value: string): string[] {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}
export function repoFor(settings: Settings, appId: string): string {
  const repo = (settings as unknown as Record<string, unknown>)[
    `REPO_${appId.toUpperCase()}`
  ];
  if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo))
    throw new Error("invalid_repository");
  return repo;
}
