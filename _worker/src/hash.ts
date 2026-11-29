import type { Formatted } from "./format";

const encoder = new TextEncoder();
function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
export async function reportHash(
  appId: string,
  formatted: Formatted,
): Promise<string> {
  return hex(
    await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(JSON.stringify([appId, formatted.title, formatted.body])),
    ),
  );
}
export async function ipHash(secret: string, ip: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(ip)));
}
