import { DurableObject } from "cloudflare:workers";
import { HOUR_MS, MINUTE_MS, threshold, type Env } from "./config";

export class PreviewLimiter extends DurableObject<Env> {
  private async update(now: number, count: boolean): Promise<number> {
    return this.ctx.storage.transaction(async (txn) => {
      const times = ((await txn.get<number[]>("times")) ?? []).filter(
        (time) => time + HOUR_MS > now,
      );
      const recent = times.filter((time) => time + MINUTE_MS > now);
      const limit = threshold(this.env.PREVIEW_MINUTE_LIMIT);
      const wait =
        recent.length >= limit
          ? recent[recent.length - limit] + MINUTE_MS - now
          : 0;
      if (count && wait === 0) {
        times.push(now);
        times.sort((a, b) => a - b);
      }
      if (times.length) {
        await txn.put("times", times);
        await txn.setAlarm(times[0] + HOUR_MS);
      } else {
        await txn.delete("times");
        await txn.deleteAlarm();
      }
      return Math.ceil(wait / 1000);
    });
  }
  async accept(now: number): Promise<number> {
    return this.update(now, true);
  }
  async alarm(info?: AlarmInvocationInfo | number): Promise<void> {
    const now = typeof info === "number" ? info : Date.now();
    await this.update(now, false);
  }
}
