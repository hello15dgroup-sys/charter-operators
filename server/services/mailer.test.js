import { describe, expect, test } from "bun:test";
import { signGasMailPayload } from "./mailer.ts";

describe("GAS dynamic mail payload signing", () => {
  test("signs the exact serialized dynamic payload using HMAC-SHA256 hex", async () => {
    const payload = {
      to: "operator@example.com",
      cc: "audit@example.com",
      bcc: "archive@example.com",
      subject: "15D OCC test",
      text: "Plain-text body",
      html: "<p>Dynamic HTML body</p>",
      template: "AUTH_TEST",
      request_id: "15D-TEST01",
      idempotency_key: "mail-test-001",
      metadata: { organisation_id: "org-test", auto_copy: "15dgroup.ng@gmail.com" },
    };
    const secret = "test-only-gas-mail-secret-with-more-than-32-characters";
    const timestamp = 1_800_000_000_000;
    const nonce = "0123456789abcdef0123456789abcdef0123456789abcdef";
    const actual = await signGasMailPayload(payload, secret, timestamp, nonce);
    const canonical = String(timestamp) + "." + nonce + "." + JSON.stringify(payload);
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const expectedBytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical)));
    const expected = Array.from(expectedBytes, (b) => b.toString(16).padStart(2, "0")).join("");
    expect(actual).toBe(expected);
    expect(actual).toMatch(/^[a-f0-9]{64}$/);
  });

  test("rejects weak secrets and malformed nonces", async () => {
    await expect(signGasMailPayload({ to: "x@example.com" }, "short", Date.now(), "a".repeat(48))).rejects.toThrow();
    await expect(signGasMailPayload({ to: "x@example.com" }, "test-only-gas-mail-secret-with-more-than-32-characters", Date.now(), "bad")).rejects.toThrow();
  });
});
