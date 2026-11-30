import { expect, test, vi } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { withDeadline } from "../src/external";
import { DAY_MS, MINUTE_MS } from "../src/config";
import type { Deadline } from "../src/external";
import { apps } from "../src/apps";
import { formatReport, marker } from "../src/format";
import { validateReport } from "../src/validation";
import type { LedgerPort } from "../src/ledger";
import { assertResult, issue, makeFixture, standardAnswers } from "./fixture";

test.each([401, 403, 404, 422])(
  "T5 GitHub %i は502 not_created",
  async (status) => {
    const f = makeFixture();
    f.mock.create = () => new Response(null, { status });
    await assertResult(await f.send(await f.payload()), 502, "not_created");
    f.mock.create = () => Response.json(issue(), { status: 201 });
    await assertResult(await f.send(await f.payload()), 201, "created");
  },
);
test.each([500, 502, 503])("T5 GitHub %i は504 unknown", async (status) => {
  const f = makeFixture();
  f.mock.create = () => new Response(null, { status });
  await assertResult(await f.send(await f.payload()), 504, "unknown");
});
test.each([403, 429])("T5 GitHub 二次レート制限 %i", async (status) => {
  const f = makeFixture();
  f.mock.create = () =>
    new Response(null, { status, headers: { "Retry-After": "1" } });
  await assertResult(await f.send(await f.payload()), 503, "not_created");
});
test("T5 GitHub 二次レート制限・ヘッダなしの403", async () => {
  const f = makeFixture();
  f.mock.create = () =>
    Response.json(
      { message: "You have exceeded a secondary rate limit." },
      { status: 403 },
    );
  await assertResult(await f.send(await f.payload()), 503, "not_created");
});
test("T5 作成要求接続断 504 unknown", async () => {
  const f = makeFixture();
  f.mock.create = () => {
    throw new Error("mock connection interrupted");
  };
  await assertResult(await f.send(await f.payload()), 504, "unknown");
});
function timeoutAt(call: number, ms: number): Deadline {
  let count = 0;
  return async (timeout, operation) => {
    if (++count === call) {
      expect(timeout).toBe(ms);
      throw new Error("mock timeout");
    }
    return operation(new AbortController().signal);
  };
}
test("T5 作成要求10秒タイムアウト 504 unknown", async () => {
  const f = makeFixture({ deadline: timeoutAt(3, 10000) });
  await assertResult(await f.send(await f.payload()), 504, "unknown");
});
test("T5 Turnstile 5秒タイムアウト 503 unknown", async () => {
  const f = makeFixture({ deadline: timeoutAt(1, 5000) });
  await assertResult(await f.send(await f.payload()), 503, "unknown");
  expect(f.githubCalls()).toBe(0);
});
test("T5 Turnstile 5xx は503 unknown", async () => {
  const f = makeFixture();
  f.mock.turnstile = () => new Response(null, { status: 500 });
  await assertResult(await f.send(await f.payload()), 503, "unknown");
});
test("T5 トークン取得失敗 503 not_created", async () => {
  const f = makeFixture();
  f.mock.token = () => new Response(null, { status: 401 });
  await assertResult(await f.send(await f.payload()), 503, "not_created");
});
test("T5 トークン取得5秒タイムアウト", async () => {
  const f = makeFixture({ deadline: timeoutAt(2, 5000) });
  await assertResult(await f.send(await f.payload()), 503, "not_created");
});
test("T5 beginの失敗 503 unknown・GitHub呼び出しなし", async () => {
  const f = makeFixture({
    ledger: (stub) => ({
      begin: async () => {
        throw new Error("mock ledger failure");
      },
      moveDay: (...args) => stub.moveDay(...args),
      finish: (...args) => stub.finish(...args),
    }),
  });
  await assertResult(await f.send(await f.payload()), 503, "unknown");
  expect(f.githubCalls()).toBe(0);
});
test("T5 作成済みはGitHubなしでexisting", async () => {
  const f = makeFixture();
  const p = await f.payload();
  await assertResult(await f.send(p), 201, "created");
  const requests = f.githubCalls();
  expect(await assertResult(await f.send(p), 200, "existing")).toMatchObject({
    receiptNumber: 1,
    issueUrl: issue().html_url,
  });
  expect(f.githubCalls()).toBe(requests);
});
test("T5 作成済みで内容が違えばcontentChanged", async () => {
  const f = makeFixture();
  const p = await f.payload();
  await f.send(p);
  const changed = await f.payload({
    submissionId: p.submissionId,
    answers: { ...standardAnswers, summary: "Changed" },
  });
  expect(
    (await assertResult(await f.send(changed), 200, "existing")).contentChanged,
  ).toBe(true);
  expect(f.created).toHaveLength(1);
});
test("T5 送信IDが違えば同じ内容でも作る", async () => {
  const f = makeFixture();
  await f.send(await f.payload(), f.ip(1));
  await assertResult(await f.send(await f.payload(), f.ip(2)), 201, "created");
  expect(f.created).toHaveLength(2);
});
async function unknown(f: ReturnType<typeof makeFixture>) {
  const p = await f.payload();
  f.mock.create = () => new Response(null, { status: 500 });
  await assertResult(await f.send(p), 504, "unknown");
  f.mock.create = () => Response.json(issue(2), { status: 201 });
  return p;
}
test("T5 504後60秒以内は409 in_progress", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  f.advance(59999);
  await assertResult(await f.send(p), 409, "in_progress");
  expect(f.created).toHaveLength(1);
});
test("T5 60秒後の照合で見つけてexisting・sinceは最初の予約1分前", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  const first = f.now();
  f.advance(MINUTE_MS);
  f.mock.list = (url) => {
    expect(url.searchParams.get("since")).toBe(
      new Date(first - MINUTE_MS).toISOString(),
    );
    expect(url.searchParams.get("state")).toBe("all");
    expect(url.searchParams.get("labels")).toBe("via-intake");
    expect(url.searchParams.get("per_page")).toBe("100");
    return Response.json([{ ...issue(), body: f.created[0].body }]);
  };
  await assertResult(await f.send(p), 200, "existing");
  expect(f.created).toHaveLength(1);
});
test("T5 60秒後に一覧になければ作る", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  f.advance(MINUTE_MS);
  await assertResult(await f.send(p), 201, "created");
  expect(f.created).toHaveLength(2);
});
async function concurrentSameId(
  f: ReturnType<typeof makeFixture>,
  p: Awaited<ReturnType<typeof f.payload>>,
) {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const create = f.mock.create;
  f.mock.create = async (url) => {
    await wait;
    return create(url);
  };
  try {
    const submit = async () => {
      const response = await f.send(p);
      if (response.status === 409) release();
      return response;
    };
    return await Promise.all([submit(), submit()]);
  } finally {
    release();
  }
}
test("T5 同じ送信IDの同時要求は1件だけ", async () => {
  const f = makeFixture();
  const p = await f.payload();
  const responses = await concurrentSameId(f, p);
  expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(f.created).toHaveLength(1);
});
test("T5 60秒後の同時再送は片方409で作成1件", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  f.advance(MINUTE_MS);
  const responses = await concurrentSameId(f, p);
  expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(f.created).toHaveLength(2);
});
test("T5 一覧101件目以降をLinkで照合", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  f.advance(MINUTE_MS);
  f.mock.list = (url) =>
    url.searchParams.get("page") === "2"
      ? Response.json([{ ...issue(101), body: f.created[0].body }])
      : Response.json(
          Array.from({ length: 100 }, (_, index) => ({
            ...issue(index + 1),
            body: "Other report",
          })),
          {
            headers: {
              Link: '<https://api.github.com/repos/oud0n/report-intake-test/issues?page=2>; rel="next"',
            },
          },
        );
  expect(
    (await assertResult(await f.send(p), 200, "existing")).receiptNumber,
  ).toBe(101);
  expect(f.created).toHaveLength(1);
});
test("T5 数字のリポジトリIDを使う同じGitHub APIのLinkもたどる", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  f.advance(MINUTE_MS);
  f.mock.list = (url) =>
    url.searchParams.get("page") === "2"
      ? Response.json([{ ...issue(101), body: f.created[0].body }])
      : Response.json([], {
          headers: {
            Link: '<https://api.github.com/repositories/123/issues?page=2>; rel="next"',
          },
        });
  expect(
    (await assertResult(await f.send(p), 200, "existing")).receiptNumber,
  ).toBe(101);
});
test("T5 一覧10ページで取り切れないなら503 unknown", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  let pages = 0;
  f.mock.list = () =>
    Response.json([], {
      headers: {
        Link: `<https://api.github.com/repos/oud0n/report-intake-test/issues?page=${++pages + 1}>; rel="next"`,
      },
    });
  f.advance(MINUTE_MS);
  await assertResult(await f.send(p), 503, "unknown");
  expect(pages).toBe(10);
  expect(f.created).toHaveLength(1);
});
test("T5 一覧全体10秒タイムアウト 503 unknown", async () => {
  const f = makeFixture({ deadline: timeoutAt(5, 10000) });
  const p = await unknown(f);
  f.advance(MINUTE_MS);
  await assertResult(await f.send(p), 503, "unknown");
});
test("T5 一覧の複数ページの合計時間を実物の時間制限で打ち切る", async () => {
  const f = makeFixture({
    // Same deadline code, with the ten-second budgets scaled down.
    deadline: (ms, operation) =>
      withDeadline(ms === 10000 ? 200 : ms, operation),
  });
  const p = await unknown(f);
  f.advance(MINUTE_MS);
  let pages = 0;
  f.mock.list = async () => {
    pages++;
    await new Promise((resolve) => setTimeout(resolve, 70));
    return Response.json([], {
      headers: {
        Link: `<https://api.github.com/repos/oud0n/report-intake-test/issues?page=${pages + 1}>; rel="next"`,
      },
    });
  };
  await assertResult(await f.send(p), 503, "unknown");
  expect(pages).toBeGreaterThan(1);
  expect(pages).toBeLessThan(10);
  expect(await reportState(f, p.submissionId)).toBe("unknown");
});
test("T5 withDeadline 成功・時間切れ・中断の通知", async () => {
  expect(await withDeadline(1000, async () => "done")).toBe("done");
  let aborted = false;
  await expect(
    withDeadline(20, (signal) => {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      return new Promise<never>(() => undefined);
    }),
  ).rejects.toThrow("timeout");
  expect(aborted).toBe(true);
  await expect(
    withDeadline(1000, async () => {
      throw new Error("operation failed");
    }),
  ).rejects.toThrow("operation failed");
});
test("T5 GitHubのリダイレクトは成功にしない", async () => {
  const redirect = (status: number) =>
    new Response(null, {
      status,
      headers: { Location: "https://api.github.com/elsewhere" },
    });
  const create = makeFixture();
  create.mock.create = () => redirect(307);
  await assertResult(
    await create.send(await create.payload()),
    502,
    "not_created",
  );
  const token = makeFixture();
  token.mock.token = () => redirect(302);
  await assertResult(
    await token.send(await token.payload()),
    503,
    "not_created",
  );
  const list = makeFixture();
  const p = await unknown(list);
  list.advance(MINUTE_MS);
  list.mock.list = () => redirect(301);
  await assertResult(await list.send(p), 503, "unknown");
});
test("T5 照合で見つけたら残りのページを取らない", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  f.advance(MINUTE_MS);
  let pages = 0;
  f.mock.list = () => {
    pages++;
    return Response.json([{ ...issue(), body: f.created[0].body }], {
      headers: {
        Link: '<https://api.github.com/repos/oud0n/report-intake-test/issues?page=2>; rel="next"',
      },
    });
  };
  await assertResult(await f.send(p), 200, "existing");
  expect(pages).toBe(1);
});
test("T5 末尾への追記・CRLFでも照合する", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  f.advance(MINUTE_MS);
  f.mock.list = () =>
    Response.json([
      {
        ...issue(),
        body: (f.created[0].body + "\n\nNote added later").replace(
          /\n/g,
          "\r\n",
        ),
      },
    ]);
  await assertResult(await f.send(p), 200, "existing");
});
test("T5 答えの中の同じ文字列には一致させない", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  f.advance(MINUTE_MS);
  const other = await f.payload({
    answers: {
      ...standardAnswers,
      what: "```\n" + marker(p.submissionId) + "\n`````",
    },
  });
  const body = formatReport(validateReport(other, apps)).body;
  expect(body).toContain(marker(p.submissionId));
  f.mock.list = () => Response.json([{ ...issue(), body }]);
  await assertResult(await f.send(p), 201, "created");
});
test("T5 一覧失敗は503 unknown・台帳は結果不明", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  f.advance(MINUTE_MS);
  f.mock.list = () => new Response(null, { status: 500 });
  await assertResult(await f.send(p), 503, "unknown");
  await assertResult(await f.send(p), 409, "in_progress");
  f.advance(MINUTE_MS);
  f.mock.list = () => Response.json([]);
  await assertResult(await f.send(p), 201, "created");
});
test("T5 照合3回を使い切ると409 unknown_exhausted", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  f.mock.list = () => new Response(null, { status: 500 });
  for (let n = 0; n < 3; n++) {
    f.advance(MINUTE_MS);
    await assertResult(await f.send(p), 503, "unknown");
  }
  f.advance(MINUTE_MS);
  await assertResult(await f.send(p), 409, "unknown_exhausted");
});
test("T5 照合中のトークン取得失敗は結果不明に戻す", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  f.advance(60 * MINUTE_MS);
  f.mock.token = () => new Response(null, { status: 500 });
  await assertResult(await f.send(p), 503, "unknown");
  await assertResult(await f.send(p), 409, "in_progress");
});
test("T5 照合後の作成4xxは502 unknown・結果不明に戻す", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  f.advance(MINUTE_MS);
  f.mock.create = () => new Response(null, { status: 422 });
  await assertResult(await f.send(p), 502, "unknown");
  await assertResult(await f.send(p), 409, "in_progress");
});
test("T5 照合中のまま60秒経過すると再照合", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  f.advance(MINUTE_MS);
  expect(
    (await f.stub.begin(p.submissionId, p.hash, "test", f.now())).kind,
  ).toBe("reconcile");
  f.advance(MINUTE_MS);
  await assertResult(await f.send(p), 201, "created");
});
function failedFinish(failures: number): (ledger: LedgerPort) => LedgerPort {
  return (ledger) => ({
    begin: (...args) => ledger.begin(...args),
    moveDay: (...args) => ledger.moveDay(...args),
    finish: async (...args) => {
      if (failures-- > 0) throw new Error("mock finish failure");
      return ledger.finish(...args);
    },
  });
}
test("T5 finishの再試行は台帳の接続を取り直す", async () => {
  let connections = 0;
  const f = makeFixture({
    ledger: (ledger) => {
      const connection = ++connections;
      return {
        begin: (...args) => ledger.begin(...args),
        moveDay: (...args) => ledger.moveDay(...args),
        // Connection 1 serves begin; connection 2 is broken for good.
        finish: async (...args) => {
          if (connection <= 2) throw new Error("mock broken connection");
          return ledger.finish(...args);
        },
      };
    },
  });
  const p = await f.payload();
  await assertResult(await f.send(p), 201, "created");
  expect(await reportState(f, p.submissionId)).toBe("created");
});
test("T5 finish 1回失敗後再試行で成功", async () => {
  const f = makeFixture({ ledger: failedFinish(1) });
  await assertResult(await f.send(await f.payload()), 201, "created");
});
test("T5 finish 2回失敗・明確な失敗でも503 unknown、60秒後照合", async () => {
  const f = makeFixture({ ledger: failedFinish(2) });
  const p = await f.payload();
  f.mock.create = () => new Response(null, { status: 422 });
  await assertResult(await f.send(p), 503, "unknown");
  f.advance(MINUTE_MS);
  f.mock.create = () => Response.json(issue(), { status: 201 });
  await assertResult(await f.send(p), 201, "created");
});
test("T5 finish 2回失敗・作成結果不明なら504 unknown", async () => {
  const f = makeFixture({ ledger: failedFinish(2) });
  const p = await f.payload();
  f.mock.create = () => new Response(null, { status: 500 });
  const result = await assertResult(await f.send(p), 504, "unknown");
  expect(result.reason).toBe("ledger_finish");
  expect(await reportState(f, p.submissionId)).toBe("processing");
  f.mock.create = () => Response.json(issue(2), { status: 201 });
  f.advance(MINUTE_MS);
  await assertResult(await f.send(p), 201, "created");
});
test("T5 finish 2回失敗でも作成成功応答・後日照合で既存に確定", async () => {
  const f = makeFixture({ ledger: failedFinish(2) });
  const p = await f.payload();
  await assertResult(await f.send(p), 201, "created");
  f.advance(MINUTE_MS);
  f.mock.list = () => Response.json([{ ...issue(), body: f.created[0].body }]);
  await assertResult(await f.send(p), 200, "existing");
  await assertResult(await f.send(p), 200, "existing");
  expect(f.created).toHaveLength(1);
});
async function stored<T>(f: ReturnType<typeof makeFixture>, key: string) {
  return runInDurableObject(f.stub, (_instance, state) =>
    state.storage.get<T>(key),
  );
}
async function reportState(f: ReturnType<typeof makeFixture>, id: string) {
  return (await stored<{ state: string }>(f, "report:" + id))?.state;
}
const dayCount = (f: ReturnType<typeof makeFixture>, now: number) =>
  stored<number>(f, "day:" + new Date(now).toISOString().slice(0, 10));
test("T5 日付を2回またぐ再送で枠がそのつど今日へ移り元の日が減る", async () => {
  const f = makeFixture();
  const first = f.now();
  await assertResult(await f.send(await f.payload(), f.ip(9)), 201, "created");
  const p = await unknown(f);
  expect(await dayCount(f, first)).toBe(2);
  f.advance(DAY_MS);
  f.mock.create = () => new Response(null, { status: 500 });
  await assertResult(await f.send(p), 504, "unknown");
  expect(await dayCount(f, first)).toBe(1);
  expect(await dayCount(f, first + DAY_MS)).toBe(1);
  f.advance(DAY_MS);
  f.mock.create = () => Response.json(issue(3), { status: 201 });
  await assertResult(await f.send(p), 201, "created");
  expect(await dayCount(f, first + DAY_MS)).toBeUndefined();
  expect(await dayCount(f, first + 2 * DAY_MS)).toBe(1);
});
test("T5 日付をまたぐ再送は枠を移す", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  f.advance(DAY_MS);
  await assertResult(await f.send(p), 201, "created");
  for (let index = 0; index < 29; index++)
    await assertResult(
      await f.send(await f.payload(), f.ip(index + 2)),
      201,
      "created",
    );
  await assertResult(
    await f.send(await f.payload(), f.ip(40)),
    429,
    "not_created",
  );
});
test("T5 日付を2回またぐ・古い日付の件数消去後の枠移動は1回", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  f.advance(DAY_MS * 2);
  await runInDurableObject(f.stub, (instance) => instance.alarm(f.now()));
  await assertResult(await f.send(p), 201, "created");
  await assertResult(await f.send(p), 200, "existing");
  for (let index = 0; index < 29; index++)
    await assertResult(
      await f.send(await f.payload(), f.ip(index + 2)),
      201,
      "created",
    );
  await assertResult(
    await f.send(await f.payload(), f.ip(40)),
    429,
    "not_created",
  );
});
test("T5 同じ日の30件到達後の結果不明の再送は作られる", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  for (let index = 0; index < 29; index++)
    await assertResult(
      await f.send(await f.payload(), f.ip(index + 2)),
      201,
      "created",
    );
  f.advance(MINUTE_MS);
  await assertResult(await f.send(p), 201, "created");
});
test("T5 照合後の今日の上限に達していると429 unknown", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  f.advance(DAY_MS);
  for (let index = 0; index < 30; index++)
    await assertResult(
      await f.send(await f.payload(), f.ip(index + 2)),
      201,
      "created",
    );
  const result = await assertResult(await f.send(p), 429, "unknown");
  expect(result.reason).toBe("daily_limit");
  await assertResult(await f.send(p), 409, "in_progress");
});
test("T5 ログに本文・鍵・トークン・IPなし", async () => {
  const f = makeFixture();
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    const p = await f.payload({
      answers: { ...standardAnswers, what: "private-sample-body" },
    });
    f.mock.create = () => {
      throw new Error(
        `private-sample-body ${f.settings.GITHUB_APP_PRIVATE_KEY} ${f.ip()} test-token-1`,
      );
    };
    await assertResult(await f.send(p), 504, "unknown");
    const logs = JSON.stringify([
      ...warning.mock.calls,
      ...error.mock.calls,
      ...log.mock.calls,
    ]);
    expect(logs).toContain("github_create_unknown");
    for (const privateValue of [
      "private-sample-body",
      f.settings.GITHUB_APP_PRIVATE_KEY,
      f.settings.TURNSTILE_SECRET,
      f.settings.IP_HASH_SECRET,
      f.ip(),
      "test-token-1",
      p.turnstileToken,
    ])
      expect(logs).not.toContain(privateValue);
  } finally {
    warning.mockRestore();
    error.mockRestore();
    log.mockRestore();
  }
});
test("T5 照合用の行が末尾にあるIssueを照合", async () => {
  const f = makeFixture();
  const p = await unknown(f);
  f.advance(MINUTE_MS);
  f.mock.list = () =>
    Response.json([{ ...issue(), body: "Other\n\n" + marker(p.submissionId) }]);
  await assertResult(await f.send(p), 200, "existing");
});
