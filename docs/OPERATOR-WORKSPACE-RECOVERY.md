# OCC operator profile and workspace recovery

## Authentication and public configuration are separate

A successful password/MFA login establishes the authenticated session. The public `/auth/config` endpoint only supplies capability metadata (sandbox availability, mail readiness, and similar UI configuration). It is not an authentication dependency.

If `/auth/config` returns malformed JSON, an unexpected envelope or an HTTP 200 HTML response, the frontend retains its last known/default UI configuration and continues to `/me`. A public configuration failure must never prevent the authenticated operator from loading their own profile.

## Profile hydration

The authenticated `/me` response is the identity authority. The app loads it before secondary workspace resources and retains it while the rest of the workspace is hydrated.

Organisation and onboarding authority records remain critical. Optional document, fleet, base, personnel, mission, KYC, financial-provider, wallet, payout, withdrawal, notification, audit, session and closure resources must not block profile access. Optional failures are surfaced as partial workspace availability.

Fallbacks are deliberately non-authoritative:
- collections are empty;
- unavailable KYC is marked `UNAVAILABLE` with no permitted actions;
- unavailable wallet balances are withheld, not represented as zero;
- provider-dependent finance actions remain disabled;
- closure status is `UNKNOWN`, not assumed active or closed.

Fallback data is never written to Supabase.

## Document Intelligence service configuration

The OCC server calls the Document Intelligence Worker API v3.2.0. Configure:
- `DOC_INTELLIGENCE_WORKER_URL` as the Worker base URL.
- `DOC_INTELLIGENCE_WORKER_TOKEN` as a server-side secret matching the Document API Worker's `DOCUMENT_API_TOKEN`.

If either value is missing, the OCC server records extraction as failed and does not fall back to a separate Gemini implementation. A 200 response is accepted only when it is valid JSON, reports API version `3.2.0`, and contains a successful extraction contract.

## API response contract

All OCC API endpoints consumed through `occApi` must return the standard envelope:

```json
{
  "success": true,
  "data": {},
  "meta": {
    "request_id": "15D-XXXXX"
  }
}
```

A successful HTTP status without valid JSON or without the required `success/data` envelope is an API contract error, not an empty successful result. The frontend error includes the endpoint path so the responsible route can be corrected.
