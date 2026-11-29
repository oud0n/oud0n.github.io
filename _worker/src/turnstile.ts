import { csv, SECOND_MS, type Settings } from "./config";
import { ServiceFailure, type Deadline, type Fetch } from "./external";
import { isRecord } from "./validation";

export async function verifyTurnstile(
  settings: Settings,
  token: string,
  ip: string,
  fetcher: Fetch,
  deadline: Deadline,
): Promise<boolean> {
  try {
    return await deadline(5 * SECOND_MS, async (signal) => {
      const response = await fetcher(
        "https://challenges.cloudflare.com/turnstile/v0/siteverify",
        {
          method: "POST",
          signal,
          body: new URLSearchParams({
            secret: settings.TURNSTILE_SECRET,
            response: token,
            remoteip: ip,
          }),
        },
      );
      if (!response.ok) throw new ServiceFailure("turnstile_service", 503);
      const result: unknown = await response.json();
      if (!isRecord(result) || typeof result.success !== "boolean")
        throw new ServiceFailure("turnstile_service", 503);
      return (
        result.success &&
        typeof result.hostname === "string" &&
        csv(settings.TURNSTILE_HOSTNAMES).includes(result.hostname) &&
        result.action === "report"
      );
    });
  } catch {
    throw new ServiceFailure("turnstile_service", 503);
  }
}
