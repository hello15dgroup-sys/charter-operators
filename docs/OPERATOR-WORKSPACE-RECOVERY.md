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
