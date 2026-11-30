import { runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";
import { DAY_MS, HOUR_MS, MINUTE_MS, REPORT_RETENTION_MS } from "../src/config";
import { ipHash } from "../src/hash";
import { assertResult, issue, makeFixture } from "./fixture";

test.each([
  [
    "常に失敗する試験用秘密",
    { success: false, "error-codes": ["invalid-input-response"] },
  ],
  [
    "使用済みトークン",
    { success: false, "error-codes": ["timeout-or-duplicate"] },
  ],
  [
    "異なるhostname",
    { success: true, hostname: "wrong.example", action: "report" },
  ],
  [
    "異なるaction",
    { success: true, hostname: "oud0n.github.io", action: "other" },
  ],
])("T6 Turnstile %s は403", async (name, response) => {
  const f = makeFixture(
    name === "常に失敗する試験用秘密"
      ? {
          settings: { TURNSTILE_SECRET: "2x0000000000000000000000000000000AA" },
        }
      : {},
  );
  f.mock.turnstile = () => Response.json(response);
  await assertResult(await f.send(await f.payload()), 403, "not_created");
  expect(f.githubCalls()).toBe(0);
  const call = f.calls[0];
  expect(call.init.body).toBeInstanceOf(URLSearchParams);
  const body = call.init.body as URLSearchParams;
  expect(body.get("secret")).toBe(f.settings.TURNSTILE_SECRET);
  expect(body.get("remoteip")).toBe(f.ip());
  expect(body.get("response")).toBe("local-test-response");
});
test("T6 使用済みトークンの再送拒否でGitHub要求が増えない", async () => {
  const f = makeFixture();
  const p = await f.payload();
  await assertResult(await f.send(p), 201, "created");
  const count = f.githubCalls();
  f.mock.turnstile = () =>
    Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] });
  await assertResult(await f.send(p), 403, "not_created");
  expect(f.githubCalls()).toBe(count);
});
test("T6 隠し欄ありなら403・外部サービス不使用", async () => {
  const f = makeFixture();
  await assertResult(
    await f.send(await f.payload({ honeypot: "filled" })),
    403,
    "not_created",
  );
  expect(f.calls).toHaveLength(0);
});
test("T6 3秒未満は403・3秒ちょうどで通る", async () => {
  const f = makeFixture();
  await assertResult(
    await f.send(await f.payload({ startedAt: f.now() - 2999 })),
    403,
    "not_created",
  );
  expect(f.calls).toHaveLength(0);
  await assertResult(
    await f.send(await f.payload({ startedAt: f.now() - 3000 })),
    201,
    "created",
  );
});
test("T6 reports 60秒の1・2件目境界", async () => {
  const f = makeFixture();
  await assertResult(await f.send(await f.payload()), 201, "created");
  f.advance(59999);
  expect(
    (await assertResult(await f.send(await f.payload()), 429, "not_created"))
      .reason,
  ).toBe("ip_limit");
  f.advance(1);
  await assertResult(await f.send(await f.payload()), 201, "created");
});
test("T6 reports 1時間の5・6件目境界", async () => {
  const f = makeFixture();
  for (let n = 0; n < 5; n++) {
    await assertResult(await f.send(await f.payload()), 201, "created");
    f.advance(MINUTE_MS);
  }
  await assertResult(await f.send(await f.payload()), 429, "not_created");
  f.advance(HOUR_MS - 5 * MINUTE_MS);
  await assertResult(await f.send(await f.payload()), 201, "created");
});
test("T6 preview 60秒の10・11件目境界", async () => {
  const f = makeFixture();
  const p = await f.payload();
  for (let n = 0; n < 10; n++)
    expect((await f.request("/preview", p)).status).toBe(200);
  f.advance(59999);
  await assertResult(await f.request("/preview", p), 429, "not_created");
  f.advance(1);
  expect((await f.request("/preview", p)).status).toBe(200);
});
test("T6 全体の30・31件目境界", async () => {
  const f = makeFixture();
  for (let n = 0; n < 30; n++)
    await assertResult(
      await f.send(await f.payload(), f.ip(n)),
      201,
      "created",
    );
  expect(
    (
      await assertResult(
        await f.send(await f.payload(), f.ip(31)),
        429,
        "not_created",
      )
    ).reason,
  ).toBe("daily_limit");
});
test("T6 not_createdの取り消しでIPと1日の枠が戻る", async () => {
  const f = makeFixture();
  for (let n = 0; n < 29; n++) await f.send(await f.payload(), f.ip(n + 1));
  f.mock.create = () => new Response(null, { status: 422 });
  await assertResult(
    await f.send(await f.payload(), f.ip(30)),
    502,
    "not_created",
  );
  f.mock.create = () => Response.json(issue(), { status: 201 });
  await assertResult(await f.send(await f.payload(), f.ip(30)), 201, "created");
  await assertResult(
    await f.send(await f.payload(), f.ip(31)),
    429,
    "not_created",
  );
});
test("T6 unknownの再送は新しい受付として数えない", async () => {
  const f = makeFixture();
  const p = await f.payload();
  f.mock.create = () => new Response(null, { status: 500 });
  await assertResult(await f.send(p), 504, "unknown");
  f.advance(MINUTE_MS);
  f.mock.create = () => Response.json(issue(), { status: 201 });
  await assertResult(await f.send(p), 201, "created");
  await assertResult(await f.send(await f.payload()), 201, "created");
});
test("T6 作成済み送信IDを再送してもGitHub要求なし", async () => {
  const f = makeFixture();
  const p = await f.payload();
  await f.send(p);
  const count = f.githubCalls();
  for (let n = 0; n < 5; n++)
    await assertResult(await f.send(p), 200, "existing");
  expect(f.githubCalls()).toBe(count);
});
test("T6 拒否した400・403・409・413・429は新しい件数に数えない", async () => {
  const f = makeFixture();
  const p = await f.payload();
  await assertResult(
    await f.send({ ...p, consent: false }),
    400,
    "not_created",
  );
  await assertResult(
    await f.send({ ...p, honeypot: "filled" }),
    403,
    "not_created",
  );
  await assertResult(
    await f.send({ ...p, hash: "0".repeat(64) }),
    409,
    "not_created",
  );
  await assertResult(
    await f.request("/reports", undefined, { raw: " ".repeat(65537) }),
    413,
    "not_created",
  );
  await assertResult(await f.send(p), 201, "created");
  const p2 = await f.payload();
  await assertResult(await f.send(p2), 429, "not_created");
  f.advance(MINUTE_MS);
  await assertResult(await f.send(p2), 201, "created");
  for (let n = 0; n < 28; n++)
    await assertResult(
      await f.send(await f.payload(), f.ip(n + 2)),
      201,
      "created",
    );
  await assertResult(
    await f.send(await f.payload(), f.ip(40)),
    429,
    "not_created",
  );
});
test("T6 1日の件数は処理中・照合中・結果不明・作成済みの合計", async () => {
  const f = makeFixture();
  const initial = f.now();
  for (let n = 0; n < 30; n++) {
    const p = await f.payload();
    const begun = await f.stub.begin(p.submissionId, p.hash, f.ip(n), initial);
    if (begun.kind !== "new") throw new Error("unexpected reservation");
    if (n % 4 === 1)
      await f.stub.finish(
        p.submissionId,
        initial,
        f.ip(n),
        { kind: "unknown" },
        initial,
      );
    if (n % 4 === 2) {
      await f.stub.finish(
        p.submissionId,
        initial,
        f.ip(n),
        { kind: "unknown" },
        initial,
      );
      expect(
        (
          await f.stub.begin(
            p.submissionId,
            p.hash,
            f.ip(n),
            initial + MINUTE_MS,
          )
        ).kind,
      ).toBe("reconcile");
    }
    if (n % 4 === 3)
      await f.stub.finish(
        p.submissionId,
        initial,
        f.ip(n),
        {
          kind: "created",
          issue: { receiptNumber: 1, issueUrl: issue().html_url },
          hash: p.hash,
        },
        initial,
      );
  }
  const p = await f.payload();
  expect(
    (await f.stub.begin(p.submissionId, p.hash, f.ip(31), initial + MINUTE_MS))
      .kind,
  ).toBe("daily_limit");
});
test("T6 29件時の同時要求で30件を超えない", async () => {
  const f = makeFixture();
  for (let n = 0; n < 29; n++) await f.send(await f.payload(), f.ip(n + 1));
  const payloads = await Promise.all([f.payload(), f.payload(), f.payload()]);
  const responses = await Promise.all(
    payloads.map((p, i) => f.send(p, f.ip(30 + i))),
  );
  expect(responses.map((r) => r.status).sort()).toEqual([201, 429, 429]);
});
test("T6 UTC日付の境目でIPの数はリセットされない", async () => {
  const f = makeFixture();
  const midnight = Math.ceil(f.now() / DAY_MS) * DAY_MS;
  f.setTime(midnight - 1000);
  await assertResult(await f.send(await f.payload()), 201, "created");
  f.advance(1000);
  await assertResult(await f.send(await f.payload()), 429, "not_created");
  f.advance(MINUTE_MS - 1000);
  await assertResult(await f.send(await f.payload()), 201, "created");
});
test("T6 IP時刻10:00・10:01がそれぞれ1時間後にalarmで消え掛け直される", async () => {
  const f = makeFixture();
  await f.send(await f.payload());
  const initial = f.now();
  f.advance(MINUTE_MS);
  await f.send(await f.payload());
  const key = "ip:" + (await ipHash(f.settings.IP_HASH_SECRET, f.ip()));
  expect(
    await runInDurableObject(f.stub, async (_instance, state) =>
      state.storage.getAlarm(),
    ),
  ).toBe(initial + HOUR_MS);
  f.advance(HOUR_MS - MINUTE_MS);
  await runInDurableObject(f.stub, async (instance, state) => {
    await instance.alarm(f.now());
    expect(await state.storage.get<number[]>(key)).toEqual([
      initial + MINUTE_MS,
    ]);
    expect(await state.storage.getAlarm()).toBe(initial + MINUTE_MS + HOUR_MS);
  });
  f.advance(MINUTE_MS);
  await runInDurableObject(f.stub, async (instance, state) => {
    await instance.alarm(f.now());
    expect(await state.storage.get(key)).toBeUndefined();
  });
});
test("T6 古い日付件数と送信IDが翌々日・30日でalarm消去", async () => {
  const f = makeFixture();
  const p = await f.payload();
  await f.send(p);
  const initial = f.now();
  const dayKey = "day:" + new Date(initial).toISOString().slice(0, 10);
  const key = "report:" + p.submissionId;
  f.setTime(Math.floor(initial / DAY_MS) * DAY_MS + 2 * DAY_MS);
  await runInDurableObject(f.stub, async (instance, state) => {
    await instance.alarm(f.now());
    expect(await state.storage.get(dayKey)).toBeUndefined();
    expect(await state.storage.get(key)).toBeDefined();
    expect(await state.storage.getAlarm()).toBe(initial + REPORT_RETENTION_MS);
  });
  f.setTime(initial + REPORT_RETENTION_MS);
  await runInDurableObject(f.stub, async (instance, state) => {
    await instance.alarm(f.now());
    expect(await state.storage.get(key)).toBeUndefined();
    expect(await state.storage.getAlarm()).toBeNull();
  });
});
test("T6 previewのIP記録も1時間後に削除", async () => {
  const f = makeFixture();
  await f.request("/preview", await f.payload());
  const key = await ipHash(f.settings.IP_HASH_SECRET, f.ip());
  const stub = f.settings.PREVIEW_LIMITER.getByName(key);
  const initial = f.now();
  f.advance(HOUR_MS);
  await runInDurableObject(stub, async (instance, state) => {
    expect(await state.storage.getAlarm()).toBe(initial + HOUR_MS);
    await instance.alarm(f.now());
    expect(await state.storage.get("times")).toBeUndefined();
    expect(await state.storage.getAlarm()).toBeNull();
  });
});

test("T6 実際のalarmの発火でIPの記録が消える", async () => {
  const f = makeFixture();
  f.setTime(Date.now() - HOUR_MS + 1500);
  await assertResult(await f.send(await f.payload()), 201, "created");
  const key = "ip:" + (await ipHash(f.settings.IP_HASH_SECRET, f.ip()));
  const read = () =>
    runInDurableObject(f.stub, (_instance, state) => state.storage.get(key));
  expect(await read()).toBeDefined();
  await expect.poll(read, { timeout: 8000 }).toBeUndefined();
}, 12000);
test("T6 実際のalarmの発火で送信IDと日付の件数が消える", async () => {
  const f = makeFixture();
  f.setTime(Date.now() - REPORT_RETENTION_MS + 1500);
  await assertResult(await f.send(await f.payload()), 201, "created");
  await expect
    .poll(
      () =>
        runInDurableObject(
          f.stub,
          async (_instance, state) => (await state.storage.list()).size,
        ),
      { timeout: 8000 },
    )
    .toBe(0);
}, 12000);

test.each([
  [-60000, 201],
  [-1, 201],
  [0, 403],
  [2999, 403],
  [3000, 201],
])("T6 入力時間の差 %iミリ秒は%i", async (elapsed, status) => {
  const f = makeFixture();
  const p = await f.payload({ startedAt: f.now() - elapsed });
  expect((await f.send(p)).status).toBe(status);
});
