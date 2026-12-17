create table if not exists public.operator_sle_versions (
  id uuid primary key default gen_random_uuid(), version text not null unique, title text not null,
  terms_markdown text not null, terms_sha256 text not null,
  status text not null default 'ACTIVE' check (status in ('DRAFT','ACTIVE','SUPERSEDED')),
  effective_at timestamptz not null default now(), created_at timestamptz not null default now()
);
create table if not exists public.operator_sle_acceptances (
  id uuid primary key default gen_random_uuid(), operator_id uuid not null references public.operators(id),
  organisation_id text not null references public.organisations(id), signed_by_user_id text not null,
  signer_name text not null, signer_title text not null, signer_email text not null,
  notification_cc text[] not null default '{}', agreement_version text not null references public.operator_sle_versions(version),
  agreement_sha256 text not null, signature_method text not null check (signature_method in ('DRAWN','UPLOADED')),
  signature_storage_path text not null, signature_sha256 text not null,
  signed_document_storage_path text not null, signed_document_sha256 text not null,
  accepted_at timestamptz not null default now(), ip_address inet, user_agent text,
  mail_dispatched boolean not null default false, mail_error text,
  status text not null default 'ACCEPTED' check (status in ('ACCEPTED','SUPERSEDED','REVOKED')),
  idempotency_key text not null unique, created_at timestamptz not null default now(),
  unique(operator_id, agreement_version)
);
create index if not exists idx_operator_sle_acceptances_org on public.operator_sle_acceptances(organisation_id, accepted_at desc);
create index if not exists idx_operator_sle_acceptances_operator on public.operator_sle_acceptances(operator_id, accepted_at desc);
alter table public.operator_sle_versions enable row level security;
alter table public.operator_sle_acceptances enable row level security;
revoke all on public.operator_sle_versions from anon, authenticated;
revoke all on public.operator_sle_acceptances from anon, authenticated;
grant all on public.operator_sle_versions to service_role;
grant all on public.operator_sle_acceptances to service_role;
insert into storage.buckets (id,name,public,file_size_limit,allowed_mime_types)
values ('operator-sle-private','operator-sle-private',false,10485760,array['image/png','image/jpeg','image/webp','text/html'])
on conflict (id) do update set public=false,file_size_limit=10485760,allowed_mime_types=excluded.allowed_mime_types;
insert into public.operator_sle_versions(version,title,terms_markdown,terms_sha256,status,effective_at)
values ('15D-OPERATOR-SLE-1.0','15D Wings™ Operator Service Level Engagement (SLE)',$sle$# 15D Wings™ Operator Service Level Engagement (SLE)

**Version:** 1.0  
**Effective date:** 17 December 2026  
**Parties:** 15D Wings™ and the participating aircraft operator identified in the signed acceptance record.

## 1. Purpose and operating relationship

This SLE records the operator's understanding of and agreement to the 15D Wings™ operator collaboration, mission activation, readiness, evidence, payout-security, phased disbursement, settlement and communication procedures. It supplements, and does not replace, any separately executed master services agreement, mission-specific contract, quote, instruction or applicable law. If a mission-specific signed contract expressly varies a commercial term, that signed contract governs for that mission.

15D Wings™ coordinates commercial, financial, information and ground-support arrangements. It is not the aircraft operator, does not exercise operational control, and does not provide a regulatory dispatch release or flight clearance. The operator, its authorised personnel and the Pilot-in-Command retain all statutory, technical, safety and operational responsibilities and final go/no-go authority.

## 2. Mission activation tiers

**Soft Hold — preliminary suitability.** The operator may be asked to indicate preliminary aircraft availability, broad suitability, positioning feasibility and commercial interest. A Soft Hold is not a final aircraft commitment, does not authorise expenditure, and does not represent full mission activation.

**Warm Activation — written mobilisation.** Following written activation, the operator may alert crew, confirm tail positioning, begin permit queues and coordinate fuel and ground suppliers. Only agreed and authorised mobilisation costs may be funded or disbursed under the applicable mission instructions. The operator must identify cost, beneficiary, currency, evidence and the date funds are required.

**Full Activation — formal operator commitment.** The aircraft and relevant crew are formally committed, and permits, fuel, supplier and ground arrangements are aligned to the mission's readiness plan. The full agreed operator payout remains secured and allocated to the mission under the applicable funding arrangement. Withdrawable amounts are released only as the applicable milestones and conditions are met.

Activation tier does not waive any readiness, safety, legal, permit, insurance, crew-duty or aircraft suitability requirement. 15D Wings™ may pause, decline or pivot an arrangement where a material requirement is not met.

## 3. Operator payout security

For a flight mission, the agreed operator payout is intended to be 100% secured and allocated to that mission under the applicable funding arrangement before the operator is invited to consider the mission. The operator portal distinguishes:

- **Agreed payout:** the commercial amount agreed for the operator.
- **Secured allocation:** the amount allocated and protected for that mission under the applicable funding arrangement.
- **Withdrawable balance:** the amount that has met the relevant release conditions and is available for withdrawal.
- **Disbursed amount:** funds already paid out.
- **Remaining secured balance:** the portion still allocated and not yet released.

100% secured does not mean 100% immediately withdrawable. A ledger allocation or internal reservation is not, by itself, a representation of legal escrow or trust custody. 15D Wings™ will describe funds as escrowed only where the actual custody arrangement and applicable legal structure support that description.

## 4. Disbursement protocol and eligible expenses

Disbursements are mission-specific, evidence-led and subject to authorisation. Eligible costs may include aircraft positioning or repositioning, landing, parking and navigation charges, ground handling, fuel, permits and regulatory charges, flight-specific supplier mobilisation, approved crew transport or positioning, and other necessary expenses directly attributable to the identified mission.

General overhead, unrelated expenses, unsupported charges, duplicated claims and expenses already funded are not eligible. An invoice or quote establishes a claimed obligation; it is not proof that payment has been made. A receipt alone does not establish that an expense was necessary or eligible.

Each request must identify the mission reference, expense description and category, supplier or beneficiary, amount and currency, reason and mission relevance, required payment date, and supporting evidence. The operator must disclose deposits, advances, credits, discounts, prior funding, refunds, rebates and any other settlement arrangement.

**Cost-incurring readiness items** may support a phased disbursement when the expense is approved, evidence is sufficient, the beneficiary and amount are validated, and the payment timing is justified. Examples include permit fees, aircraft positioning, approved crew positioning, fuel supplier payments and ground handling.

**Non-cost-incurring readiness items** may advance mission readiness but do not create an artificial expense or reimbursement entitlement. Examples include assigning an aircraft already in the fleet, allocating existing crew, internal scheduling, existing fuel credit and submitting current evidence already held on file. Neither category changes the agreed operator contract value.

Possible review outcomes are approval, partial approval, return for clarification, further verification or decline. Approval of one expense does not automatically approve another. Unused advances, excess funds, supplier refunds and credits must be disclosed and reconciled promptly.

## 5. Evidence submission and email protocol

The operator should submit evidence through the relevant authenticated portal workflow wherever available. Evidence may include supplier invoices, quotes, payment instructions, authority assessments, airport tariffs, contracts, fuel documents, receipts, proof of payment, supplier confirmations and other mission-specific records.

Every submission must carry the mission reference. For email submissions, use this subject format:

**[MISSION REFERENCE] – [EXPENSE CATEGORY] – [AIRPORT / LOCATION]**

Example: **[M-2026-00128] – LANDING CHARGE – DNAA**

The email must state the expense, supplier or beneficiary, amount and currency, reason, required payment date, payment status (unpaid, paid, deposit or credit), and any prior funding. Attach legible supporting documents. Do not send passwords, access codes, private keys or wallet recovery phrases by email.

The operator may nominate additional notification recipients in the SLE signature workflow. Those addresses are used for SLE and relevant operator communications; the operator remains responsible for keeping them accurate and authorised. Mission-specific communication should retain the mission reference in the subject or message.

## 6. Five mission-readiness pillars

The operator is responsible for supplying accurate, current information and meeting applicable requirements across:

1. **Permits:** required landing, overflight, traffic and other authorisations, including expedited arrangements for urgent missions.
2. **Aircraft setup:** aircraft identity, tail assignment, configuration, availability and mission-specific technical evidence. The MEL or latest relevant technical document should be supplied when requested by Mission Intelligence. A current aircraft-level document may be reused only where it remains valid and relevant.
3. **Crew readiness:** crew availability, qualifications, licensing, duty-time, rest and other applicable requirements.
4. **Fuel assurance:** supplier, uplift plan, fuel availability, payment or credit status and evidence appropriate to the mission.
5. **Capital security:** mission funding, agreed operator payout allocation, approved expense support and the applicable release conditions.

A maintenance or technical incompatibility that makes the aircraft unsuitable for the mission is a hard stop for that aircraft. The operator must notify 15D Wings™ promptly so an alternative can be considered. Pending permits or fuel arrangements may remain in progress only where the mission plan permits and the relevant deadline can still be met. A pending item must never be represented as approved or complete.

## 7. Urgent missions and Sub-72 protocol

A Sub-72 mission follows the same core readiness and evidence gates as a standard mission, but the available time is compressed. No safety, regulatory, aircraft, crew or evidence requirement is waived merely because the request is urgent.

The operator and client remain responsible for obtaining required permits unless a written mission instruction expressly assigns a specific coordination task. Expedited charges and other additional costs must be quoted with amount, currency, reason, beneficiary and supporting evidence, then authorised before they are treated as payable.

## 8. Redundancy, pivot and operator discipline

15D Wings™ may coordinate primary, secondary and reserve alternatives to protect mission continuity. Operator roles are mission-specific and may rotate through the Operator Rotational Matrix (ORM); no operator has a permanent primary position or guaranteed mission allocation.

The operator must promptly report aircraft or crew unavailability, technical incompatibility, permit or fuel failure, material schedule changes, conflicting evidence, supplier changes or any circumstance that could affect the mission. A pivot is a controlled recovery action, not a penalty by itself. Existing contractual rights and properly authorised costs remain subject to the applicable agreement and reconciliation.

## 9. Settlement methods and financial-provider arrangements

**Operators receiving settlement in Nigeria:** the standard route is a verified NGN Dedicated Virtual Account (DVA) or other approved virtual-account arrangement, where the operator and relevant product are eligible. A DVA is a dedicated account reference used to identify and reconcile incoming funds. Virtual-account arrangements are intended to support efficient, potentially same-day financial settlement. Actual timing depends on provider and bank cut-off times, KYC/AML checks, transaction validation, system availability and any applicable restrictions; same-day settlement is not guaranteed.

**Operators based outside Nigeria:** the standard settlement preference is USDT stablecoin, subject to the operator's eligibility, the supported asset and network, wallet verification, screening, transaction limits and written agreement of the settlement instructions. International operators who prefer a different payment method must contact the Internal Command Centre (ICC) to discuss available options before payout instructions are finalised. Never send funds to an unverified wallet or use a network different from the one confirmed for the transaction.

15D Wings™ works with financial providers for relevant banking, virtual-account, payment and digital-asset services. Applicable provider authorisations are product- and jurisdiction-specific. The relevant provider and service route will be identified during payout onboarding or in the applicable transaction instructions. Operators may ask the ICC for the provider and relevant authorisation details before using a payment route.

The operator must provide accurate beneficiary details and promptly report any change. Payment destination setup, KYC and account creation are separate controls; a destination is not active until the relevant verification and approval steps are complete.

## 10. Communication and ICC support

The operator may contact the ICC through the mission-specific in-platform chat when that feature is enabled, or by email:

- **Operations and mission matters:** ops@15dwings.com.ng
- **ICC support and assistance:** icc@15dwings.com.ng

Include the mission reference, operator organisation, concise issue description and relevant evidence. Use CC recipients only where they are authorised to receive the information. The mission chat is a coordination and record-keeping channel between the operator's OCC users and the ICC; it does not replace formal contract notices, regulatory reporting, emergency procedures, PIC instructions or written mission approvals. Do not use WhatsApp as an official mission record channel.

## 11. Operator commitments

By signing, the operator confirms that it will:

- provide accurate, complete and authentic information and supporting evidence;
- submit expenses against the correct mission and disclose prior funding, advances, credits and refunds;
- use disbursed funds only for the approved mission expense;
- retain and provide receipts, supplier confirmations and reconciliation evidence when requested;
- promptly disclose changes affecting cost, readiness, availability, beneficiary or settlement;
- cooperate with reasonable verification, reconciliation and audit requests;
- keep authorised signatories, notification emails and payout details current; and
- comply with applicable aviation, financial-crime, sanctions, data-protection and other legal obligations.

Non-compliance may result in rejection or recovery of unsupported funds, additional verification, temporary restriction or suspension of future disbursements or mission participation, and contractual escalation where appropriate.

## 12. 15D Wings™ commitments

Subject to the applicable contract, funding arrangement, verification and mission conditions, 15D Wings™ will communicate mission activation status, the agreed payout and secured/withdrawable/disbursed distinctions, evidence requirements, outstanding release conditions and material coordination updates through the operator portal or authorised communication channels. 15D Wings™ will review submitted evidence and communicate an outcome or request clarification. A submission is not approval, and a payment acknowledgement or reference is not independent proof of provider settlement.

## 13. Electronic signature and authority

The person signing confirms that they are an authorised representative of the operator with authority to accept this SLE on its behalf; that they have reviewed the complete version identified in the acceptance record; and that the signature image and electronic acceptance are intended to authenticate this agreement. The signed version, its content hash, signer identity, timestamp, signature file and notification record are retained as an auditable agreement record.

The operator may draw a signature or upload an image of an existing signature. The signature image is stored privately and is accessible only through authenticated operator or authorised ICC workflows. Each new SLE version may require a new acceptance. The operator should download and retain its signed copy.

## 14. Agreement hierarchy and changes

This SLE records the current operator collaboration and service procedures. It does not amend statutory obligations or transfer operational control. Any amendment will be issued as a new version with its own content hash and acceptance record. The signed version remains retrievable for the operator and authorised ICC personnel.$sle$,encode(extensions.digest(convert_to($sle$# 15D Wings™ Operator Service Level Engagement (SLE)

**Version:** 1.0  
**Effective date:** 17 December 2026  
**Parties:** 15D Wings™ and the participating aircraft operator identified in the signed acceptance record.

## 1. Purpose and operating relationship

This SLE records the operator's understanding of and agreement to the 15D Wings™ operator collaboration, mission activation, readiness, evidence, payout-security, phased disbursement, settlement and communication procedures. It supplements, and does not replace, any separately executed master services agreement, mission-specific contract, quote, instruction or applicable law. If a mission-specific signed contract expressly varies a commercial term, that signed contract governs for that mission.

15D Wings™ coordinates commercial, financial, information and ground-support arrangements. It is not the aircraft operator, does not exercise operational control, and does not provide a regulatory dispatch release or flight clearance. The operator, its authorised personnel and the Pilot-in-Command retain all statutory, technical, safety and operational responsibilities and final go/no-go authority.

## 2. Mission activation tiers

**Soft Hold — preliminary suitability.** The operator may be asked to indicate preliminary aircraft availability, broad suitability, positioning feasibility and commercial interest. A Soft Hold is not a final aircraft commitment, does not authorise expenditure, and does not represent full mission activation.

**Warm Activation — written mobilisation.** Following written activation, the operator may alert crew, confirm tail positioning, begin permit queues and coordinate fuel and ground suppliers. Only agreed and authorised mobilisation costs may be funded or disbursed under the applicable mission instructions. The operator must identify cost, beneficiary, currency, evidence and the date funds are required.

**Full Activation — formal operator commitment.** The aircraft and relevant crew are formally committed, and permits, fuel, supplier and ground arrangements are aligned to the mission's readiness plan. The full agreed operator payout remains secured and allocated to the mission under the applicable funding arrangement. Withdrawable amounts are released only as the applicable milestones and conditions are met.

Activation tier does not waive any readiness, safety, legal, permit, insurance, crew-duty or aircraft suitability requirement. 15D Wings™ may pause, decline or pivot an arrangement where a material requirement is not met.

## 3. Operator payout security

For a flight mission, the agreed operator payout is intended to be 100% secured and allocated to that mission under the applicable funding arrangement before the operator is invited to consider the mission. The operator portal distinguishes:

- **Agreed payout:** the commercial amount agreed for the operator.
- **Secured allocation:** the amount allocated and protected for that mission under the applicable funding arrangement.
- **Withdrawable balance:** the amount that has met the relevant release conditions and is available for withdrawal.
- **Disbursed amount:** funds already paid out.
- **Remaining secured balance:** the portion still allocated and not yet released.

100% secured does not mean 100% immediately withdrawable. A ledger allocation or internal reservation is not, by itself, a representation of legal escrow or trust custody. 15D Wings™ will describe funds as escrowed only where the actual custody arrangement and applicable legal structure support that description.

## 4. Disbursement protocol and eligible expenses

Disbursements are mission-specific, evidence-led and subject to authorisation. Eligible costs may include aircraft positioning or repositioning, landing, parking and navigation charges, ground handling, fuel, permits and regulatory charges, flight-specific supplier mobilisation, approved crew transport or positioning, and other necessary expenses directly attributable to the identified mission.

General overhead, unrelated expenses, unsupported charges, duplicated claims and expenses already funded are not eligible. An invoice or quote establishes a claimed obligation; it is not proof that payment has been made. A receipt alone does not establish that an expense was necessary or eligible.

Each request must identify the mission reference, expense description and category, supplier or beneficiary, amount and currency, reason and mission relevance, required payment date, and supporting evidence. The operator must disclose deposits, advances, credits, discounts, prior funding, refunds, rebates and any other settlement arrangement.

**Cost-incurring readiness items** may support a phased disbursement when the expense is approved, evidence is sufficient, the beneficiary and amount are validated, and the payment timing is justified. Examples include permit fees, aircraft positioning, approved crew positioning, fuel supplier payments and ground handling.

**Non-cost-incurring readiness items** may advance mission readiness but do not create an artificial expense or reimbursement entitlement. Examples include assigning an aircraft already in the fleet, allocating existing crew, internal scheduling, existing fuel credit and submitting current evidence already held on file. Neither category changes the agreed operator contract value.

Possible review outcomes are approval, partial approval, return for clarification, further verification or decline. Approval of one expense does not automatically approve another. Unused advances, excess funds, supplier refunds and credits must be disclosed and reconciled promptly.

## 5. Evidence submission and email protocol

The operator should submit evidence through the relevant authenticated portal workflow wherever available. Evidence may include supplier invoices, quotes, payment instructions, authority assessments, airport tariffs, contracts, fuel documents, receipts, proof of payment, supplier confirmations and other mission-specific records.

Every submission must carry the mission reference. For email submissions, use this subject format:

**[MISSION REFERENCE] – [EXPENSE CATEGORY] – [AIRPORT / LOCATION]**

Example: **[M-2026-00128] – LANDING CHARGE – DNAA**

The email must state the expense, supplier or beneficiary, amount and currency, reason, required payment date, payment status (unpaid, paid, deposit or credit), and any prior funding. Attach legible supporting documents. Do not send passwords, access codes, private keys or wallet recovery phrases by email.

The operator may nominate additional notification recipients in the SLE signature workflow. Those addresses are used for SLE and relevant operator communications; the operator remains responsible for keeping them accurate and authorised. Mission-specific communication should retain the mission reference in the subject or message.

## 6. Five mission-readiness pillars

The operator is responsible for supplying accurate, current information and meeting applicable requirements across:

1. **Permits:** required landing, overflight, traffic and other authorisations, including expedited arrangements for urgent missions.
2. **Aircraft setup:** aircraft identity, tail assignment, configuration, availability and mission-specific technical evidence. The MEL or latest relevant technical document should be supplied when requested by Mission Intelligence. A current aircraft-level document may be reused only where it remains valid and relevant.
3. **Crew readiness:** crew availability, qualifications, licensing, duty-time, rest and other applicable requirements.
4. **Fuel assurance:** supplier, uplift plan, fuel availability, payment or credit status and evidence appropriate to the mission.
5. **Capital security:** mission funding, agreed operator payout allocation, approved expense support and the applicable release conditions.

A maintenance or technical incompatibility that makes the aircraft unsuitable for the mission is a hard stop for that aircraft. The operator must notify 15D Wings™ promptly so an alternative can be considered. Pending permits or fuel arrangements may remain in progress only where the mission plan permits and the relevant deadline can still be met. A pending item must never be represented as approved or complete.

## 7. Urgent missions and Sub-72 protocol

A Sub-72 mission follows the same core readiness and evidence gates as a standard mission, but the available time is compressed. No safety, regulatory, aircraft, crew or evidence requirement is waived merely because the request is urgent.

The operator and client remain responsible for obtaining required permits unless a written mission instruction expressly assigns a specific coordination task. Expedited charges and other additional costs must be quoted with amount, currency, reason, beneficiary and supporting evidence, then authorised before they are treated as payable.

## 8. Redundancy, pivot and operator discipline

15D Wings™ may coordinate primary, secondary and reserve alternatives to protect mission continuity. Operator roles are mission-specific and may rotate through the Operator Rotational Matrix (ORM); no operator has a permanent primary position or guaranteed mission allocation.

The operator must promptly report aircraft or crew unavailability, technical incompatibility, permit or fuel failure, material schedule changes, conflicting evidence, supplier changes or any circumstance that could affect the mission. A pivot is a controlled recovery action, not a penalty by itself. Existing contractual rights and properly authorised costs remain subject to the applicable agreement and reconciliation.

## 9. Settlement methods and financial-provider arrangements

**Operators receiving settlement in Nigeria:** the standard route is a verified NGN Dedicated Virtual Account (DVA) or other approved virtual-account arrangement, where the operator and relevant product are eligible. A DVA is a dedicated account reference used to identify and reconcile incoming funds. Virtual-account arrangements are intended to support efficient, potentially same-day financial settlement. Actual timing depends on provider and bank cut-off times, KYC/AML checks, transaction validation, system availability and any applicable restrictions; same-day settlement is not guaranteed.

**Operators based outside Nigeria:** the standard settlement preference is USDT stablecoin, subject to the operator's eligibility, the supported asset and network, wallet verification, screening, transaction limits and written agreement of the settlement instructions. International operators who prefer a different payment method must contact the Internal Command Centre (ICC) to discuss available options before payout instructions are finalised. Never send funds to an unverified wallet or use a network different from the one confirmed for the transaction.

15D Wings™ works with financial providers for relevant banking, virtual-account, payment and digital-asset services. Applicable provider authorisations are product- and jurisdiction-specific. The relevant provider and service route will be identified during payout onboarding or in the applicable transaction instructions. Operators may ask the ICC for the provider and relevant authorisation details before using a payment route.

The operator must provide accurate beneficiary details and promptly report any change. Payment destination setup, KYC and account creation are separate controls; a destination is not active until the relevant verification and approval steps are complete.

## 10. Communication and ICC support

The operator may contact the ICC through the mission-specific in-platform chat when that feature is enabled, or by email:

- **Operations and mission matters:** ops@15dwings.com.ng
- **ICC support and assistance:** icc@15dwings.com.ng

Include the mission reference, operator organisation, concise issue description and relevant evidence. Use CC recipients only where they are authorised to receive the information. The mission chat is a coordination and record-keeping channel between the operator's OCC users and the ICC; it does not replace formal contract notices, regulatory reporting, emergency procedures, PIC instructions or written mission approvals. Do not use WhatsApp as an official mission record channel.

## 11. Operator commitments

By signing, the operator confirms that it will:

- provide accurate, complete and authentic information and supporting evidence;
- submit expenses against the correct mission and disclose prior funding, advances, credits and refunds;
- use disbursed funds only for the approved mission expense;
- retain and provide receipts, supplier confirmations and reconciliation evidence when requested;
- promptly disclose changes affecting cost, readiness, availability, beneficiary or settlement;
- cooperate with reasonable verification, reconciliation and audit requests;
- keep authorised signatories, notification emails and payout details current; and
- comply with applicable aviation, financial-crime, sanctions, data-protection and other legal obligations.

Non-compliance may result in rejection or recovery of unsupported funds, additional verification, temporary restriction or suspension of future disbursements or mission participation, and contractual escalation where appropriate.

## 12. 15D Wings™ commitments

Subject to the applicable contract, funding arrangement, verification and mission conditions, 15D Wings™ will communicate mission activation status, the agreed payout and secured/withdrawable/disbursed distinctions, evidence requirements, outstanding release conditions and material coordination updates through the operator portal or authorised communication channels. 15D Wings™ will review submitted evidence and communicate an outcome or request clarification. A submission is not approval, and a payment acknowledgement or reference is not independent proof of provider settlement.

## 13. Electronic signature and authority

The person signing confirms that they are an authorised representative of the operator with authority to accept this SLE on its behalf; that they have reviewed the complete version identified in the acceptance record; and that the signature image and electronic acceptance are intended to authenticate this agreement. The signed version, its content hash, signer identity, timestamp, signature file and notification record are retained as an auditable agreement record.

The operator may draw a signature or upload an image of an existing signature. The signature image is stored privately and is accessible only through authenticated operator or authorised ICC workflows. Each new SLE version may require a new acceptance. The operator should download and retain its signed copy.

## 14. Agreement hierarchy and changes

This SLE records the current operator collaboration and service procedures. It does not amend statutory obligations or transfer operational control. Any amendment will be issued as a new version with its own content hash and acceptance record. The signed version remains retrievable for the operator and authorised ICC personnel.$sle$,'UTF8'),'sha256'),'hex'),'ACTIVE','2026-12-17T00:00:00Z')
on conflict (version) do nothing;