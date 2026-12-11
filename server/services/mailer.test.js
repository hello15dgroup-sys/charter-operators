import { describe, expect, test } from "bun:test";
import { buildGasMailPayload, getMailerReadiness } from "./mailer.ts";

describe("GAS direct mail relay payload", () => {
  test("builds clean direct JSON payload without secrets or HMAC fields", () => {
    const payload = buildGasMailPayload({
      to: ["operator@example.com"],
      subject: "15D Wings™ OCC test",
      html: "<p>Dynamic HTML body</p>",
      text: "Plain-text body",
      template: "EMAIL_VERIFICATION",
      metadata: { request_id: "req_test012345678" },
    });

    expect(payload.request_id).toBe("req_test012345678");
    expect(payload.to).toEqual(["operator@example.com"]);
    expect(payload.bcc).toContain("15dgroup.ng@gmail.com");
    expect(payload.from_address).toBe("ops@15dwings.com.ng");
    expect(payload.html_body).toBe("<p>Dynamic HTML body</p>");
    expect("signature" in payload).toBe(false);
  });

  test("readiness depends only on GAS_MAIL_WEBHOOK_URL", () => {
    const prevUrl = process.env.GAS_MAIL_WEBHOOK_URL;
    const prevSecret = process.env.GAS_HMAC_SECRET;
    try {
      delete process.env.GAS_HMAC_SECRET;
      process.env.GAS_MAIL_WEBHOOK_URL = "https://script.google.com/macros/s/demo/exec";
      const ready = getMailerReadiness();
      expect(ready.urlConfigured).toBe(true);
      expect(ready.configured).toBe(true);
    } finally {
      if (prevUrl === undefined) delete process.env.GAS_MAIL_WEBHOOK_URL;
      else process.env.GAS_MAIL_WEBHOOK_URL = prevUrl;
      if (prevSecret === undefined) delete process.env.GAS_HMAC_SECRET;
      else process.env.GAS_HMAC_SECRET = prevSecret;
    }
  });
});
