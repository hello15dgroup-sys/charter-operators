# OCC Mission Communications Integration

The OCC portal uses the shared `15d-comms` Cloudflare Worker. It does not create a second message store or accept ORM identities from browser input.

## Runtime flow

1. The existing OCC session remains the browser's only credential.
2. The OCC Worker verifies the session, active `operator_users` record, active organisation membership, recognised role and permanent ORM link.
3. The Worker signs a five-minute HS256 assertion with `COMMS_ISSUER_SECRET` and sends it over the `COMMS_SERVICE` binding.
4. The assertion contains the verified user ID, organisation ID, actor type OCC and permanent `operators.operator_id` ORM identity.
5. The shared communications Worker verifies the issuer key and active conversation membership before returning history or issuing a one-use WebSocket ticket.
6. The WebSocket handshake uses the communications Worker's short-lived single-use ticket. The OCC Worker does not require a browser bearer token on that handshake; the communications Worker revalidates the ticket and membership itself.

## Mission UI

The accepted mission workspace displays the ICC mission chat panel when an ICC-provisioned `MISSION_ICC_OCC` conversation exists for that mission reference. If ICC has not yet provisioned the channel, the operator sees a clear pending state and can refresh. The panel supports persistent messages, live WebSocket updates, private attachments, safe inline formatting and the separate Cloudflare Realtime call flow.

## Required configuration

- Add a Cloudflare service binding in `wrangler.toml`: `COMMS_SERVICE` → `15d-comms`.
- Set OCC Worker secret `COMMS_ISSUER_SECRET` to the same value as the `occ` entry in the communications Worker's `COMMS_ISSUER_KEYS` JSON.
- Do not expose the issuer secret in `VITE_*` variables, frontend bundles, or browser storage.
- Ensure the communications Worker has its separate `COMMS_DATA_ENCRYPTION_KEY`, `COMMS_TICKET_SECRET`, `COMMS_PROVISIONING_SECRET`, Supabase service role key, GAS relay URL and Cloudflare Calls credentials configured.

## Boundaries

- The OCC portal does not create or provision conversations; ICC's authenticated mission-authority endpoint provisions the mission channel from trusted mission, ORM, organisation and participant records.
- The OCC browser never submits `orm_identity`, `actor_id` or participant lists.
- Email is notification only. The Durable Object SQLite database is the persistent chat history.
- AES-GCM application encryption at rest is not end-to-end encryption. The trusted communications Worker can decrypt after membership validation.
