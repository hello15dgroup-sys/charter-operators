-- Private upload bucket for operator corporate KYC evidence.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'occ-kyc-evidence',
  'occ-kyc-evidence',
  false,
  20971520,
  array['application/pdf','image/jpeg','image/png','image/webp','image/heic','image/heif']
)
on conflict (id) do update
set public = false,
    file_size_limit = 20971520,
    allowed_mime_types = excluded.allowed_mime_types;
