import { DurableObject } from "cloudflare:workers";
import {
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  REPORT_RETENTION_MS,
  threshold,
  type Env,
} from "./config";
import type { Issue } from "./responses";

export const LEDGER_NAME = "intake";
export type ReportState = "processing" | "reconciling" | "unknown" | "created";
export interface Entry {
  state: ReportState;
  hash: string;
  firstAt: number;
  updatedAt: number;
  day: string;
  reconciliations: number;
  issue?: Issue;
}
export type BeginResult =
  | { kind: "new" | "reconcile"; entry: Entry }
  | { kind: "existing"; issue: Issue; contentChanged: boolean }
  | { kind: "in_progress" | "unknown_exhausted" | "daily_limit" }
  | { kind: "ip_limit"; retryAfterSeconds: number };
export type FinishResult =
  | { kind: "created"; issue: Issue; hash: string }
  | { kind: "not_created" | "unknown" };
export interface LedgerPort {
  begin(
    id: string,
    hash: string,
    ipKey: string,
    now: number,
  ): Promise<BeginResult>;
  moveDay(id: string, generation: number, now: number): Promise<boolean>;
  finish(
    id: string,
    generation: number,
    ipKey: string,
    finish: FinishResult,
    now: number,
  ): Promise<void>;
}
const reportKey = (id: string) => `report:${id}`;
const ipStorageKey = (ip: string) => `ip:${ip}`;
const dayKey = (day: string) => `day:${day}`;
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

async function decrement(
  txn: DurableObjectTransaction,
  day: string,
): Promise<void> {
  const key = dayKey(day);
  const count = await txn.get<number>(key);
  if (count !== undefined && count > 0) {
    if (count === 1) await txn.delete(key);
    else await txn.put(key, count - 1);
  }
}

// The records and alarm are changed in the same storage transaction.
async function pruneAndSchedule(
  txn: DurableObjectTransaction,
  now: number,
): Promise<void> {
  let next = Infinity;
  for (const [key, entry] of await txn.list<Entry>({ prefix: "report:" })) {
    const expires = entry.firstAt + REPORT_RETENTION_MS;
    if (expires <= now) await txn.delete(key);
    else next = Math.min(next, expires);
  }
  for (const [key, times] of await txn.list<number[]>({ prefix: "ip:" })) {
    const remaining = times.filter((time) => time + HOUR_MS > now);
    if (!remaining.length) await txn.delete(key);
    else {
      if (remaining.length !== times.length) await txn.put(key, remaining);
      next = Math.min(next, remaining[0] + HOUR_MS);
    }
  }
  for (const [key] of await txn.list<number>({ prefix: "day:" })) {
    const expires = Date.parse(key.slice(4)) + 2 * DAY_MS;
    if (expires <= now) await txn.delete(key);
    else next = Math.min(next, expires);
  }
  if (Number.isFinite(next)) await txn.setAlarm(next);
  else await txn.deleteAlarm();
}
export class IntakeLedger extends DurableObject<Env> implements LedgerPort {
  private async act<T>(
    now: number,
    action: (txn: DurableObjectTransaction) => Promise<T>,
  ): Promise<T> {
    return this.ctx.storage.transaction(async (txn) => {
      await pruneAndSchedule(txn, now);
      const result = await action(txn);
      await pruneAndSchedule(txn, now);
      return result;
    });
  }

  async begin(
    id: string,
    hash: string,
    ipKey: string,
    now: number,
  ): Promise<BeginResult> {
    return this.act(now, async (txn) => {
      const key = reportKey(id);
      const previous = await txn.get<Entry>(key);
      if (previous) {
        if (previous.state === "created" && previous.issue) {
          return {
            kind: "existing",
            issue: previous.issue,
            contentChanged: previous.hash !== hash,
          };
        }
        if (now - previous.updatedAt < MINUTE_MS)
          return { kind: "in_progress" };
        if (previous.reconciliations >= threshold(this.env.RECONCILE_LIMIT))
          return { kind: "unknown_exhausted" };
        const entry: Entry = {
          ...previous,
          state: "reconciling",
          updatedAt: now,
          reconciliations: previous.reconciliations + 1,
        };
        await txn.put(key, entry);
        return { kind: "reconcile", entry };
      }
      const ipKeyStored = ipStorageKey(ipKey);
      const times = (await txn.get<number[]>(ipKeyStored)) ?? [];
      const recent = times.filter((time) => time + MINUTE_MS > now);
      const minuteLimit = threshold(this.env.REPORT_MINUTE_LIMIT);
      const hourLimit = threshold(this.env.REPORT_HOUR_LIMIT);
      let wait = 0;
      if (recent.length >= minuteLimit)
        wait = Math.max(
          wait,
          recent[recent.length - minuteLimit] + MINUTE_MS - now,
        );
      if (times.length >= hourLimit)
        wait = Math.max(wait, times[times.length - hourLimit] + HOUR_MS - now);
      if (wait > 0)
        return { kind: "ip_limit", retryAfterSeconds: Math.ceil(wait / 1000) };
      const day = utcDay(now);
      const count = (await txn.get<number>(dayKey(day))) ?? 0;
      if (count >= threshold(this.env.DAILY_LIMIT))
        return { kind: "daily_limit" };
      const entry: Entry = {
        state: "processing",
        hash,
        firstAt: now,
        updatedAt: now,
        day,
        reconciliations: 0,
      };
      await txn.put(key, entry);
      await txn.put(
        ipKeyStored,
        [...times, now].sort((a, b) => a - b),
      );
      await txn.put(dayKey(day), count + 1);
      return { kind: "new", entry };
    });
  }
  async moveDay(id: string, generation: number, now: number): Promise<boolean> {
    return this.act(now, async (txn) => {
      const key = reportKey(id);
      const entry = await txn.get<Entry>(key);
      if (
        !entry ||
        entry.updatedAt !== generation ||
        entry.state !== "reconciling"
      )
        throw new Error("stale_reservation");
      const day = utcDay(now);
      if (day === entry.day) return true;
      const count = (await txn.get<number>(dayKey(day))) ?? 0;
      if (count >= threshold(this.env.DAILY_LIMIT)) return false;
      await txn.put(dayKey(day), count + 1);
      await decrement(txn, entry.day);
      await txn.put(key, { ...entry, day });
      return true;
    });
  }
  async finish(
    id: string,
    generation: number,
    ipKey: string,
    finish: FinishResult,
    now: number,
  ): Promise<void> {
    await this.act(now, async (txn) => {
      const key = reportKey(id);
      const entry = await txn.get<Entry>(key);
      // A committed cancellation has no record. Never cancel a newer reservation.
      if (!entry) return;
      if (entry.state === "created" && finish.kind === "created") return;
      if (entry.state === "unknown" && finish.kind === "unknown") return;
      if (
        entry.updatedAt !== generation ||
        (entry.state !== "processing" && entry.state !== "reconciling")
      ) {
        throw new Error("stale_reservation");
      }
      if (finish.kind === "created") {
        await txn.put(key, {
          ...entry,
          state: "created",
          hash: finish.hash,
          issue: finish.issue,
          updatedAt: now,
        });
      } else if (
        finish.kind === "not_created" &&
        entry.state === "processing"
      ) {
        await txn.delete(key);
        await decrement(txn, entry.day);
        const ipKeyStored = ipStorageKey(ipKey);
        const times = (await txn.get<number[]>(ipKeyStored)) ?? [];
        const index = times.indexOf(entry.firstAt);
        if (index !== -1) times.splice(index, 1);
        if (times.length) await txn.put(ipKeyStored, times);
        else await txn.delete(ipKeyStored);
      } else {
        await txn.put(key, { ...entry, state: "unknown", updatedAt: now });
      }
    });
  }
  async alarm(info?: AlarmInvocationInfo | number): Promise<void> {
    const now = typeof info === "number" ? info : Date.now();
    await this.ctx.storage.transaction((txn) => pruneAndSchedule(txn, now));
  }
}
