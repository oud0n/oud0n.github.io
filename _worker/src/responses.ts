export type Outcome =
  | "created"
  | "existing"
  | "not_created"
  | "in_progress"
  | "unknown_exhausted"
  | "unknown";
export type FailureOutcome = Exclude<Outcome, "created" | "existing">;

export interface Result {
  status: number;
  body: Record<string, unknown>;
}
export function failure(
  status: number,
  reason: string,
  outcome: FailureOutcome = "not_created",
  extra: Record<string, unknown> = {},
): Result {
  return { status, body: { outcome, reason, ...extra } };
}
export interface Issue {
  receiptNumber: number;
  issueUrl: string;
}
export function success(
  outcome: "created" | "existing",
  issue: Issue,
  contentChanged = false,
): Result {
  return {
    status: outcome === "created" ? 201 : 200,
    body: {
      outcome,
      ...issue,
      ...(contentChanged ? { contentChanged: true } : {}),
    },
  };
}
export class InvalidInput extends Error {
  constructor(public readonly result: Result) {
    super("invalid_input");
  }
}
