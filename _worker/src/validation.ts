import type { App } from "./apps";
import { hasVisibleText } from "./format";
import { failure, InvalidInput } from "./responses";

const MAX_BODY_BYTES = 64 * 1024;
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function invalid(field: string): never {
  throw new InvalidInput(
    failure(400, "invalid_field", "not_created", { field }),
  );
}

export async function readJson(request: Request): Promise<unknown> {
  if (
    request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !==
    "application/json"
  ) {
    throw new InvalidInput(failure(403, "forbidden"));
  }
  if (Number(request.headers.get("Content-Length")) > MAX_BODY_BYTES)
    throw new InvalidInput(failure(413, "too_large"));
  if (!request.body) return invalid("body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new InvalidInput(failure(413, "too_large"));
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const data = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(data),
    ) as unknown;
  } catch {
    return invalid("body");
  }
}
export interface Report {
  app: App;
  submissionId: string;
  answers: Record<string, string>;
}
export interface Submission extends Report {
  consent: true;
  honeypot: string;
  startedAt: number;
  turnstileToken: string;
  hash: string;
}
export function validateReport(input: unknown, apps: readonly App[]): Report {
  if (!isRecord(input)) return invalid("body");
  const app = apps.find((app) => app.id === input.appId);
  if (!app) return invalid("appId");
  if (
    typeof input.submissionId !== "string" ||
    !/^[A-Za-z0-9_-]{22}$/.test(input.submissionId)
  )
    return invalid("submissionId");
  if (!isRecord(input.answers)) return invalid("answers");
  const answers: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  for (const id of Object.keys(input.answers)) {
    if (!app.questions.some((q) => q.id === id)) return invalid(id);
  }
  for (const question of app.questions) {
    const raw = input.answers[question.id];
    if (raw === undefined && !question.required) continue;
    if (typeof raw !== "string") return invalid(question.id);
    const answer = hasVisibleText(raw) ? raw.trim() : "";
    if (!answer && question.required) return invalid(question.id);
    if (!answer) continue;
    if (
      question.type === "choice"
        ? !question.choices.some((choice) => choice.value === answer)
        : [...answer].length > question.maxLength
    )
      return invalid(question.id);
    answers[question.id] = answer;
  }
  return { app, submissionId: input.submissionId, answers };
}
export function validateSubmission(
  input: unknown,
  apps: readonly App[],
): Submission {
  const report = validateReport(input, apps);
  if (!isRecord(input)) return invalid("body");
  if (input.consent !== true) return invalid("consent");
  if (typeof input.hash !== "string" || !/^[a-f0-9]{64}$/.test(input.hash))
    return invalid("hash");
  if (
    typeof input.honeypot !== "string" ||
    typeof input.startedAt !== "number" ||
    !Number.isFinite(input.startedAt) ||
    typeof input.turnstileToken !== "string" ||
    !input.turnstileToken
  ) {
    throw new InvalidInput(failure(403, "forbidden"));
  }
  return {
    ...report,
    consent: true,
    honeypot: input.honeypot,
    startedAt: input.startedAt,
    turnstileToken: input.turnstileToken,
    hash: input.hash,
  };
}
