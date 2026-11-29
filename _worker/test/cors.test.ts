import { expect, test } from "vitest";
import { assertResult, makeFixture } from "./fixture";

test("T7 OPTIONSに正しいCORSヘッダで応答", async () => {
  const f = makeFixture();
  const response = await f.request("/reports", undefined, {
    method: "OPTIONS",
  });
  expect(response.status).toBe(204);
  expect(response.headers.get("Access-Control-Allow-Origin")).toBe(
    "https://oud0n.github.io",
  );
  expect(response.headers.get("Access-Control-Allow-Methods")).toContain(
    "POST",
  );
  expect(response.headers.get("Access-Control-Allow-Headers")).toContain(
    "Content-Type",
  );
  expect(response.headers.get("Vary")).toBe("Origin");
});
test("T7 許可外Originは403で許可ヘッダなし", async () => {
  const f = makeFixture();
  const response = await f.request("/apps", undefined, {
    origin: "https://other.example",
  });
  await assertResult(response, 403, "not_created");
  expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  expect(response.headers.get("Vary")).toBe("Origin");
});
test("T7 失敗応答にもCORSとVary", async () => {
  const f = makeFixture();
  const response = await f.request("/reports", undefined, { raw: "{" });
  await assertResult(response, 400, "not_created");
  expect(response.headers.get("Access-Control-Allow-Origin")).toBe(
    "https://oud0n.github.io",
  );
  expect(response.headers.get("Vary")).toBe("Origin");
});
test("T7 stagingは同一Originのみ許容しCORS不要", async () => {
  const f = makeFixture({ settings: { ALLOWED_ORIGINS: "" } });
  const response = await f.request("/apps", undefined, {
    origin: "https://worker.example",
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  await assertResult(await f.request("/apps"), 403, "not_created");
});
