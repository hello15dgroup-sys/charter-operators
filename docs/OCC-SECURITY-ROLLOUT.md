# OCC Security Rollout — Cloudflare, Supabase, TOTP MFA and GAS

This rollout is intentionally staged. Do not merge/deploy the draft until the build and integration tests pass.

## Cloudflare Worker secrets

Set the required secrets with Wrangler from a trusted terminal or the Cloudflare dashboard. Never commit secret values.

## Cloudflare deployment

The earlier deployment log did not show `SUPABASE_SERVICE_ROLE_KEY`, `OCC_SESSION_SECRET`, `OCC_MFA_ENCRYPTION_KEY`, `GAS_MAIL_SECRET` or `GAS_MAIL_WEBHOOK_URL` among the Worker bindings. Add them as Cloudflare Worker secrets before deploying this branch. Production startup now fails closed when durable Supabase persistence is unavailable; it will not silently use an ephemeral Worker filesystem.

Set the existing Supabase service-role key from your trusted secret manager:

```sh
printf %s "$SUPABASE_SERVICE_ROLE_KEY" | npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
openssl rand -base64 48 | tr -d '\\n' | npx wrangler secret put OCC_SESSION_SECRET
openssl rand -hex 32 | npx wrangler secret put OCC_MFA_ENCRYPTION_KEY
openssl rand -base64 48 | tr -d '\\n' | npx wrangler secret put GAS_MAIL_SECRET
printf %s "$GAS_MAIL_WEBHOOK_URL" | npx wrangler secret put GAS_MAIL_WEBHOOK_URL
```

The GAS secret must be copied into the Apps Script Script Property through its protected settings UI; do not put the secret in the repository.

## GAS deployment

1. Open the Apps Script project that currently owns the OCC mail relay.
2. Replace its source with `supabase/gas_mailer.gs`.
3. In **Project Settings → Script Properties**, create `GAS_MAIL_SECRET` with the exact same value configured as the Cloudflare Worker secret.
4. Deploy a new Web App version: execute as the owning account; access can be Anyone because every request is HMAC authenticated and time-bound.
5. Update `GAS_MAIL_WEBHOOK_URL` in Cloudflare to the new `/exec` URL.
6. Send a test message only to an internal test mailbox and confirm the JSON response has `ok: true` and a `message_id`.

Do not leave the old relay deployment active if it accepts requests with an absent secret.

## Authentication controls

- Passwords are stored as PBKDF2-SHA-256 hashes using 310,000 iterations and a per-password random salt.
- Password recovery tokens are random, hashed at rest, expire, and are consumed once. Operator account activation is based on successful access-code redemption and password setup; email verification is not a sign-in prerequisite.
- Email changes remain pending until the new address confirms its code; existing sessions are revoked after the identity change.
- Access-code redemption updates the upstream `operator_access_codes` row and inserts the OCC claim ledger in one Postgres transaction; redeemed invitation codes cannot be used as a returning-user login credential.
- Password login, registration, recovery and MFA have persistent database-backed throttling/lockout.
- Sessions are signed and also stored in `occ_auth_sessions`; every protected request checks session revocation/expiry and current database membership.

## Document Intelligence fallback

- Document files are first persisted to private storage. If storage fails, the upload remains blocked and is not placed in the review queue because ICC would have no durable evidence to inspect.
- If the Document Intelligence Worker or its AI extraction provider is unavailable, the stored file is marked `UNDER_REVIEW` and appears in the authenticated ICC manual-review queue.
- Inconclusive deterministic validation is also routed to manual review.
- ICC review endpoints are `GET /v1/icc/compliance/manual-review-queue` and `POST /v1/icc/compliance/manual-review/:resourceType/:resourceId/decision`. They require ICC staff authentication and the `DOCUMENT_REVIEW` permission.
- Manual decisions require a reviewer note and are audit logged with the authenticated ICC reviewer ID and role. Manual approval is labelled `MANUALLY_REVIEWED`; it does not claim independent confirmation from a regulator.
- Operator, crew and mission evidence are supported. Manual approval/rejection does not bypass unrelated operational or mission-integrity gates.

## Authenticator enrollment

The OCC account security control starts an enrollment and displays a manual TOTP setup key. Add it to Google Authenticator, Microsoft Authenticator, 1Password or another RFC 6238 authenticator. Enter the current six-digit code to confirm.

Recovery codes are shown once. Save them in an approved password manager or other secure recovery location. Each recovery code is single-use. Disabling MFA requires a current authenticator or unused recovery code.

## Database

The additive migrations create the OCC core schema and protected auth/MFA/mail tables. The new security tables have RLS enabled and no policies for anon/authenticated; access is intended through the server service-role client only.

## Still required before production

- Complete an end-to-end test against a disposable OCC operator account: access-code registration, password login without an email-verification step, TOTP challenge, recovery code, logout, refresh and password reset. Test email-change confirmation separately if that workflow remains enabled.
- Run a concurrent end-to-end redemption test against the actual external `operator_access_codes` source. The upstream row update and OCC claim ledger are now atomic in one Postgres function; verify the application path and mail/onboarding flow with a disposable invitation.
- Add QR enrollment and explicit recovery-code acknowledgement/download UI. The current setup works with authenticator apps using the manual TOTP secret and one-time recovery codes.
- Configure the Cloudflare secrets and GAS Script Property, deploy the updated GAS script, and run a test-recipient email delivery check. No live email has been sent by this work.
- Review the remaining non-authentication OCC business-state snapshot writes for cross-isolate transactional consistency before calling the entire dashboard multi-instance safe.
- Review three pre-existing Supabase SECURITY DEFINER views flagged critical by the Database Advisor: `vw_architect_portal`, `vw_strategic_lead_portal`, and `vw_treasury_portal`. They currently grant SELECT to `authenticated`; the architect and treasury views include passenger/financial fields. They were not changed here because their intended staff-role access rules and underlying RLS policies need a separate review.

## Security boundary

The GAS relay response confirms that Apps Script accepted the message for sending. It is not a downstream inbox-delivery receipt. Mail delivery, bounces and complaints need provider-side telemetry if stronger delivery assurance is required.


## ICC Admin service-to-service evidence review

The dedicated ICC Admin Worker now has a signed service gateway for OCC manual document review. The ICC Worker authenticates the active Compliance & Integrity staff session with AAL2, then forwards only a signed request to the OCC service.

- Internal upstream prefix: `/v1/internal/icc/compliance`
- Reuses the existing manual-review queue, original-file preview and decision handlers.
- Service authentication verifies a timestamp, one-time nonce and HMAC over the request body hash.
- Nonces are consumed through `icc_authority_request_nonces`; replay or nonce-store failure is rejected.
- The service assertion grants only `DOCUMENT_REVIEW` and cannot be supplied directly by the browser.

Configure `OCC_COMPLIANCE_SHARED_SECRET` as a server-side secret on both the Charter Operators service and ICC Worker. Never commit the secret or expose it to the browser. The ICC Worker uses the `OCC_COMPLIANCE_API_URL` origin to reach this service.

The ICC Admin deployment guide is `docs/ICC-EVIDENCE-REVIEW-DEPLOYMENT.md` in the ICC repository.