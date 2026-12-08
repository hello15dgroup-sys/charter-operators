# OCC Security Rollout — Cloudflare, Supabase, TOTP MFA and GAS

This rollout is intentionally staged. Do not merge/deploy the draft until the build and integration tests pass.

## Cloudflare Worker secrets

Set these with Wrangler from a trusted terminal or the Cloudflare dashboard. Never commit secret values.

```sh
openssl rand -base64 48 | tr -d '\n' | npx wrangler secret put OCC_SESSION_SECRET
openssl rand -hex 32 | npx wrangler secret put OCC_MFA_ENCRYPTION_KEY
openssl rand -base64 48 | tr -d '\n' | npx wrangler secret put GAS_MAIL_SECRET
```

The MFA encryption secret accepts a 32-byte key represented as 64 hex characters or base64url. Back it up in an approved secret manager. Losing it makes enrolled TOTP seeds undecryptable.

Also set `GAS_MAIL_WEBHOOK_URL` to the deployed Apps Script Web App URL. Existing aliases are retained for compatibility, but use the canonical variable.

## GAS deployment

1. Open the Apps Script project that currently owns the OCC mail relay.
2. Replace its source with `supabase/gas_mailer.gs`.
3. In **Project Settings → Script Properties**, create `GAS_MAIL_SECRET` with the exact same value configured as the Cloudflare Worker secret.
4. Deploy a new Web App version: execute as the owning account; access can be Anyone because every request is HMAC authenticated and time-bound.
5. Update `GAS_MAIL_WEBHOOK_URL` in Cloudflare to the new `/exec` URL.
6. Send a test message only to an internal test mailbox and confirm the JSON response has `ok: true` and a `message_id`.

Do not leave the old relay deployment active if it accepts requests with an absent secret.

## Authenticator enrollment

The OCC account security control starts an enrollment and displays a manual TOTP setup key. Add it to Google Authenticator, Microsoft Authenticator, 1Password or another RFC 6238 authenticator. Enter the current six-digit code to confirm.

Recovery codes are shown once. Save them in an approved password manager or other secure recovery location. Each recovery code is single-use. Disabling MFA requires a current authenticator or unused recovery code.

## Database

The additive migrations create the OCC core schema and protected auth/MFA/mail tables. The new security tables have RLS enabled and no policies for anon/authenticated; access is intended through the server service-role client only.

## Still required before production

- Move all OCC user, organisation membership, session and revocation authority from the process-local snapshot model to normalized transactional persistence.
- Use the durable auth session/token tables in actual login, refresh, logout and revocation handlers.
- Add endpoint-level rate limits for login, verification, password recovery and MFA; the schema is present, but full rate-limit enforcement is still outstanding.
- Convert verification and reset tokens to hashed, expiring, one-time records.
- Require verification of the new address before completing email changes.
- Migrate legacy scrypt password hashes to a tested Cloudflare-compatible asynchronous KDF without forcing unsafe resets.
- Test access-code redemption under concurrent requests and enforce it atomically in Postgres.
- Add QR enrollment, explicit recovery-code acknowledgement and a complete authenticator-management screen.
- Run the CI build, integration tests, and a test-recipient mail delivery check.

## Security boundary

The GAS relay response confirms that Apps Script accepted the message for sending. It is not a downstream inbox-delivery receipt. Mail delivery, bounces and complaints need provider-side telemetry if stronger delivery assurance is required.
