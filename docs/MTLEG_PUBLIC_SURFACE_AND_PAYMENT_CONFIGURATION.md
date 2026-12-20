# MTLEG Public Surface, Customer Offer and Payment Configuration

## Public HTML surface

The Worker serves server-rendered HTML at:
- `GET /empty-legs` — current public inventory directory.
- `GET /empty-legs/{public_reference}` — public opportunity detail and interest form.
- `GET /sitemap.xml` — indexable, active published opportunities.
- `GET /robots.txt` — crawler rules and sitemap location.
- `POST /empty-legs/{public_reference}/interest` — public customer interest intake.

Opportunity pages are HTML-first, include canonical/Open Graph metadata and schema.org Offer structured data, and do not require client-side JavaScript to expose the opportunity details. Expired, withdrawn and unapproved inventory is not returned. Tokenised customer offer pages are noindex.

The hostname configured in `MTLEG_PUBLIC_URL` must be routed to this same Cloudflare Worker. A dedicated public hostname is recommended, separate from the authenticated operator dashboard.

## Customer offer workflow

- `GET /mtleg/offer/{offer_id}?token=...` — secure, token-bound offer page.
- `POST /mtleg/offer/{offer_id}/accept` — records explicit acceptance via `mtleg_customer_accept_offer`.
- `POST /mtleg/offer/{offer_id}/payment-method` — issues configured bank/USDT instructions via `mtleg_select_payment_method`.
- `POST /mtleg/offer/{offer_id}/payment-evidence` — records customer payment evidence via `mtleg_record_payment_evidence`.

The offer access token is random, emailed to the customer, stored only as a SHA-256 hash, bound to the offer and expiry, and required for all customer actions. Mission activation does not occur on offer acceptance or evidence submission.

## Required Cloudflare Worker variables

Existing pricing variables:
- `MTLEG_VAT_RATE` — fractional rate applied to the 15D platform fee (e.g. `0.075` only where legally applicable).
- `MTLEG_PROCESSING_RATE_BANK_TRANSFER` — fractional processor rate for bank transfer (e.g. `0.025` only where contractually applicable).
- `MTLEG_USD_PER_NGN` — USD value of one NGN, captured when the opportunity is priced.

Public and notification variables:
- `MTLEG_PUBLIC_URL` — canonical HTTPS public Empty Leg hostname.
- `APP_URL` — authenticated operator dashboard base URL.
- `MTLEG_ICC_WORKSPACE_URL` — authenticated ICC workspace URL.
- `MTLEG_STRATEGIC_AUTHORITY_NOTIFICATION_EMAILS` — semicolon- or comma-separated Strategic Authority notification recipients.
- `MTLEG_STRATEGIC_AUTHORITY_WORKSPACE_URL` — authenticated Strategic Authority workspace URL.

Payment instruction variables are JSON strings and must contain real, verified settlement details before the associated method is enabled:
- `MTLEG_PAYMENT_INSTRUCTIONS_USD`: `{"bank_name":"...","account_name":"...","account_number":"...","bank_address":"..."}`
- `MTLEG_PAYMENT_INSTRUCTIONS_NGN`: `{"bank_name":"...","account_name":"...","account_number":"...","bank_code":"..."}`
- `MTLEG_PAYMENT_INSTRUCTIONS_USDT`: `{"network":"...","wallet_address":"..."}`

Do not commit real account or wallet details to the repository. The application will not show a payment method unless its corresponding instruction configuration is present and valid.

## Payment controls and current boundaries

- USD bank transfer is only available for USD-denominated offers.
- NGN bank transfer is only available for NGN-denominated offers.
- USDT is only available for USD-denominated offers; the configured network and wallet are displayed to the token-authenticated customer.
- Customer-entered bank references or blockchain transaction hashes are evidence only. They do not verify settlement.
- Strategic Authority must independently verify the underlying bank settlement or blockchain transaction before payment is marked VERIFIED and before mission activation.
- Card payment is intentionally not enabled in this release. A real gateway adapter, checkout-session creation, signed callback verification, idempotency and reconciliation are required. A static checkout URL is not sufficient.
- Automated blockchain confirmation is not included; the current USDT path is evidence submission for independent verification.

## Event ownership and automatic publication doctrine

| Event | Owner | Meaning |
|---|---|---|
| Operator declaration | Operator | The authorised operator declares a genuine intended aircraft movement, confirms the submitted facts and commercial terms, and authorises publication. |
| `MTLEG_AUTO_PUBLISHED` | System | The server has validated operator identity and standing, ORM eligibility, verified aircraft authority, route and time window, expiry, operator confirmation and server-calculated pricing. The listing is published without routine ICC approval. |
| `MTLEG_AUTO_PUBLICATION_BLOCKED` | System / ICC | A deterministic publication check could not complete. The listing remains unpublished and is routed to ICC for exception review. |
| `MTLEG_ICC_INTERVENTION` | ICC | An authorised, region-scoped ICC officer records a reason and marks a listing unavailable or withdraws it. |
| `MTLEG_INTEREST_RECEIVED` | System / Operator / ICC | Customer interest recorded; operator and relevant oversight recipients are notified. Interest is not a booking. |
| `MTLEG_FORMAL_OFFER_ISSUED` | Operator | The operator freshly reconfirms availability and issues a customer-specific offer. |
| `MTLEG_CUSTOMER_OFFER_ACCEPTED` | Customer | Customer accepts the issued terms; this is not mission activation. |
| `MTLEG_PAYMENT_EVIDENCE_RECEIVED` | Customer / System | Payment reference or transaction hash received; Strategic Authority verification is pending. |
| `MTLEG_PAYMENT_VERIFIED` | Strategic Authority | Independent settlement verification; payment verification belongs to Strategic Authority, not ICC mission coordination. |
| `MTLEG_MISSION_ACTIVATED` | Strategic Authority / System | The normal mission activation command is recorded after all required checks. |

ICC does not routinely re-verify the operator's declaration or approve every listing. The system checks operator identity and standing, ORM eligibility, verified aircraft authority, the exact aircraft model/registration and passenger capacity against the authorised fleet record, route and time window, expiry, operator declaration and server-calculated pricing. ICC retains regional oversight, audit visibility, exception review and intervention authority. Publication is not a guarantee of continued availability or a confirmed booking. The operator must reconfirm availability before a firm customer offer. Legacy ICC verification and approval endpoints remain for historical records and controlled exception handling; they are not the normal path for new submissions.


## Broker published-inventory feed

The public worker also exposes a read-only JSON feed for the authenticated broker application:

- `GET /api/public/empty-legs`
- `OPTIONS /api/public/empty-legs`

The feed returns only currently published, unexpired opportunities and public customer-facing fields: public reference, route, departure window, aircraft type, available seats, customer price, currency, expiry, public description, publication status and canonical public URL. It does not expose operator identity, internal notes, operator net price, passenger data, or private evidence.

The feed is intentionally public and read-only. It sends permissive CORS headers because the data is already published for public discovery. The broker app uses it to display the published inventory and open/copy canonical public opportunity links. It does not create an enquiry, issue an offer, accept payment, or activate a mission.

## Stakeholder interfaces

- **Operator:** `src/views/EmptyLegsView.tsx` in the OCC portal. Operators declare and submit genuine opportunities. Successful deterministic checks publish them automatically; operators manage customer interest and issue formal offers only after a fresh availability reconfirmation. The operator inventory shows the canonical public link after publication.
- **ICC:** the Commercial Distribution module in `ICC-Admin-15DWings` consumes the existing ICC API through an authenticated Worker proxy. Staff must have active employment, AAL2 and the server-issued `empty_leg.manage` permission. Verification, commercial approval and publication remain separate commands.
- **Public customer:** the server-rendered `/empty-legs` directory and individual `/empty-legs/{public_reference}` pages use the public customer visual system and remain crawlable.
- **Broker:** the Published Empty Legs desk in `Broker-15D-Wings` reads the public JSON feed and provides canonical links for client sharing.

## Deployment configuration

Set `MTLEG_PUBLIC_URL` on the charter-operators Worker to the final HTTPS public hostname before operator submissions are enabled, because system-validated submissions publish immediately. The publication API fails closed when this value is missing or invalid. The same value is used to generate canonical customer links and public share links. Do not substitute a guessed hostname; provision the DNS route and Worker custom domain first.

The ICC Worker requires `MTLEG_API_BASE_URL` pointing to the charter-operators Worker origin. The repository's `wrangler.toml` now declares the existing operator origin. Keep this origin aligned with the deployed charter-operators custom domain.

The broker app can override its feed endpoint with `VITE_MTLEG_PUBLIC_API_URL`; otherwise it uses the current operator Worker endpoint `https://operator.15dwings.com.ng/api/public/empty-legs`.
