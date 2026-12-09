import { describe, expect, test } from "bun:test";
import {
  hashPassword,
  verifyPassword,
  randomNumericCode,
  randomToken,
  signSessionPayload,
  verifySessionPayload,
  generateTotpSecret,
  totpOtpAuthUri,
  totpAt,
} from "./workerCrypto.ts";

describe("Cloudflare-safe OCC cryptography", () => {
  test("password hashes are salted PBKDF2 and verify only the matching password", async () => {
    const password = "OCC-Test-Password-2026!";
    const encoded = await hashPassword(password);
    expect(encoded.startsWith("pbkdf2-sha256$100000$")).toBe(true);
    expect(await verifyPassword(password, encoded)).toBe(true);
    expect(await verifyPassword("wrong-password", encoded)).toBe(false);
  });

  test("random tokens are URL-safe and high entropy", () => {
    const first = randomToken(32);
    const second = randomToken(32);
    expect(first.length).toBeGreaterThanOrEqual(40);
    expect(first).not.toBe(second);
    expect(/^[A-Za-z0-9_-]+$/.test(first)).toBe(true);
  });

  test("numeric verification and reset codes have exact digit lengths", () => {
    const c6 = randomNumericCode(6);
    const c8 = randomNumericCode(8);
    expect(c6).toMatch(/^\d{6}$/);
    expect(c8).toMatch(/^\d{8}$/);
  });

  test("session signatures round-trip and reject tampering", async () => {
    const secret = "test-only-session-secret-at-least-32-characters";
    const payload = { sid: crypto.randomUUID(), uid: "occ-test-user", orgId: "occ-test-org", exp: Date.now() + 60_000 };
    const token = await signSessionPayload(payload, secret);
    expect(await verifySessionPayload(token, secret)).toEqual(payload);
    expect(await verifySessionPayload(token + "tampered", secret)).toBeNull();
  });

  test("TOTP implementation matches the RFC 6238 SHA-1 test vector", async () => {
    const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    expect(await totpAt(secret, 1)).toBe("287082");
  });

  test("TOTP enrollment secret and URI are compatible with authenticator apps", () => {
    const secret = generateTotpSecret();
    expect(secret.length).toBeGreaterThanOrEqual(30);
    expect(/^[A-Z2-7]+$/.test(secret)).toBe(true);
    expect(totpOtpAuthUri(secret, "operator@example.com")).toContain("otpauth://totp/");
    expect(totpOtpAuthUri(secret, "operator@example.com")).toContain("algorithm=SHA1");
  });
});
