# OCC operator profile and workspace recovery

## Authentication is separate from workspace hydration

A successful password/MFA login establishes the authenticated session. The OCC frontend then loads the operator profile and workspace resources. Failure in a secondary workspace endpoint must not be reported as a failed login or force the operator to register again.

The frontend loads the authenticated `/me` profile first and retains it while workspace resources are fetched. If the organisation or onboarding authority record cannot be loaded, the recovery view still shows the authenticated operator identity and the failing API endpoint.

## Optional service failures

Document, fleet, base, personnel, mission, KYC, financial-provider, wallet, payout, withdrawal, notification, audit, session and closure resources are loaded independently with safe fallbacks. A failure in one optional service must not block the organisation profile or onboarding shell.

Fallbacks are deliberately non-authoritative:
- collections are empty;
- unavailable KYC is marked `UNAVAILABLE` with no permitted actions;
- unavailable wallet balances are withheld and shown as unavailable, not as zero;
- provider-dependent finance actions remain disabled;
- closure status is `UNKNOWN`, not assumed active or closed.

A partial load produces a visible notice naming the unavailable service groups. The backend remains authoritative; fallback data is never written to Supabase.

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
