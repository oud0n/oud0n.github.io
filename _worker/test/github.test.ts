import { expect, test } from "vitest";
import { MINUTE_MS } from "../src/config";
import { assertResult, makeFixture, publicKey, issue } from "./fixture";
import { signJwt } from "../src/github";

const decode = (chunk: string) =>
  Uint8Array.from(atob(chunk.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
    c.charCodeAt(0),
  );

test("T4 RS256 JWTの署名・iat exp iss", async () => {
  const f = makeFixture();
  const [head, body, signature] = (await signJwt(f.settings, f.now())).split(
    ".",
  );
  const header = JSON.parse(new TextDecoder().decode(decode(head))) as Record<
    string,
    unknown
  >;
  const claims = JSON.parse(new TextDecoder().decode(decode(body))) as {
    iat: number;
    exp: number;
    iss: string;
  };
  expect(header.alg).toBe("RS256");
  expect(claims).toEqual({
    iat: f.now() / 1000 - 60,
    exp: f.now() / 1000 + 9 * 60,
    iss: "test-client",
  });
  expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
  expect(
    await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      publicKey,
      decode(signature),
      new TextEncoder().encode(head + "." + body),
    ),
  ).toBe(true);
});
test("T4 トークン要求のリポジトリ名・権限・全GitHubヘッダ", async () => {
  const f = makeFixture();
  await assertResult(await f.send(await f.payload()), 201, "created");
  const requests = f.calls.filter(
    (call) => call.url.hostname === "api.github.com",
  );
  expect(JSON.parse(String(requests[0].init.body))).toEqual({
    repositories: ["report-intake-test"],
    permissions: { issues: "write" },
  });
  for (const call of requests) {
    const headers = new Headers(call.init.headers);
    expect(headers.get("User-Agent")).toBeTruthy();
    expect(headers.get("Accept")).toBe("application/vnd.github+json");
    expect(headers.get("X-GitHub-Api-Version")).toBeTruthy();
  }
});
test("T4 トークン使い回し・期限5分前の作り直し", async () => {
  const f = makeFixture();
  await f.send(await f.payload(), f.ip(1));
  await f.send(await f.payload(), f.ip(2));
  const tokens = () =>
    f.calls.filter((c) => c.url.pathname.endsWith("access_tokens")).length;
  expect(tokens()).toBe(1);
  f.advance(55 * MINUTE_MS);
  await f.send(await f.payload(), f.ip(3));
  expect(tokens()).toBe(2);
});
test("T4 401は1回だけトークンを作り直す", async () => {
  const f = makeFixture();
  f.mock.create = () => new Response(null, { status: 401 });
  await assertResult(await f.send(await f.payload()), 502, "not_created");
  expect(f.created).toHaveLength(2);
  expect(
    f.calls.filter((c) => c.url.pathname.endsWith("access_tokens")),
  ).toHaveLength(2);
  expect(
    f.calls
      .filter((c) => c.url.pathname.endsWith("/issues"))
      .map((c) => new Headers(c.init.headers).get("Authorization")),
  ).toEqual(["Bearer test-token-1", "Bearer test-token-2"]);
});
test("T4 401後の作り直しが成功", async () => {
  const f = makeFixture();
  f.mock.create = () =>
    f.created.length === 1
      ? new Response(null, { status: 401 })
      : Response.json(issue(), { status: 201 });
  await assertResult(await f.send(await f.payload()), 201, "created");
  expect(f.created).toHaveLength(2);
});

test("T4 一覧の401で更新し作成の401では二度目の更新をしない", async () => {
  const f = makeFixture();
  const p = await f.payload();
  f.mock.create = () => new Response(null, { status: 500 });
  await assertResult(await f.send(p), 504, "unknown");
  f.advance(MINUTE_MS);
  let lists = 0;
  f.mock.list = () =>
    ++lists === 1 ? new Response(null, { status: 401 }) : Response.json([]);
  f.mock.create = () => new Response(null, { status: 401 });
  await assertResult(await f.send(p), 502, "unknown");
  expect(lists).toBe(2);
  expect(
    f.calls.filter((call) => call.url.pathname.endsWith("access_tokens")),
  ).toHaveLength(2);
  expect(f.created).toHaveLength(2);
  for (const request of f.calls.filter(
    (call) => call.url.hostname === "api.github.com",
  )) {
    expect(new Headers(request.init.headers).get("User-Agent")).toBeTruthy();
  }
});
