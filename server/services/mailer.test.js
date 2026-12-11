import { describe, expect, test } from "bun:test";
import { signGasMailPayload } from "./mailer.ts";

describe("GAS v2 mail payload signing", () => {
  test("signs the exact GAS v2 canonical string using HMAC-SHA256 hex", async () => {
    const payloadJson = JSON.stringify({
      request_id: "req_test012345678",
      to: ["operator@example.com"],
      cc: [],
      bcc: ["15dgroup.ng@gmail.com"],
      subject: "15D OCC test",
      html_body: "<p>Dynamic HTML body</p>",
      text_body: "Plain-text body",
      from_address: "ops@15dwings.com.ng",
    });
    const secret = "test-only-gas-hmac-secret-with-more-than-32-characters";
    const timestamp = "1800000000000";
    const nonce = "0123456789abcdef0123456789abcdef";
    const actual = await signGasMailPayload(payloadJson, secret, timestamp, nonce);
    const canonical = timestamp + "\n" + nonce + "\n" + payloadJson;
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const expectedBytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical)));
    const expected = Array.from(expectedBytes, (b) => b.toString(16).padStart(2, "0")).join("");
    expect(actual).toBe(expected);
    expect(actual).toMatch(/^[a-f0-9]{64}$/);
  });

  test("rejects weak secrets and malformed nonces", async () => {
    await expect(signGasMailPayload("{}", "short", "1800000000000", "0123456789abcdef0123456789abcdef")).rejects.toThrow();
    await expect(signGasMailPayload("{}", "test-only-gas-hmac-secret-with-more-than-32-characters", "1800000000000", "short")).rejects.toThrow();
  });
});
