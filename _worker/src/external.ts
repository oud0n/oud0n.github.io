export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export type Clock = () => number;
export type Deadline = <T>(
  ms: number,
  operation: (signal: AbortSignal) => Promise<T>,
) => Promise<T>;
export const withDeadline: Deadline = async (ms, operation) => {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new Error("timeout"));
    }, ms);
  });
  try {
    return await Promise.race([operation(abort.signal), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};
export class ServiceFailure extends Error {
  constructor(
    public readonly kind: string,
    public readonly status: number,
  ) {
    super(kind);
  }
}
