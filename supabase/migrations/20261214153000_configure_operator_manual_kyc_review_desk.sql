-- Configure a manual review lane; this is not an automated third-party KYC provider.
insert into public.operator_kyc_providers (
  provider_code, display_name, adapter_key, provider_status,
  supported_jurisdictions, capabilities, provider_metadata
)
values (
  '15D_MANUAL_REVIEW',
  '15D Manual Compliance Desk',
  'MANUAL_REVIEW',
  'ACTIVE',
  array['NG','GLOBAL'],
  array['CORPORATE_KYC','IDENTITY_VERIFICATION','AML_SCREENING'],
  jsonb_build_object(
    'execution_mode','MANUAL',
    'review_owner','15D_COMPLIANCE',
    'automated_verification',false,
    'notes','Manual review only. This provider record does not represent an external identity or AML verification service.'
  )
)
on conflict (provider_code) do update
set display_name = excluded.display_name,
    provider_status = 'ACTIVE',
    supported_jurisdictions = excluded.supported_jurisdictions,
    capabilities = excluded.capabilities,
    provider_metadata = excluded.provider_metadata,
    updated_at = now();
