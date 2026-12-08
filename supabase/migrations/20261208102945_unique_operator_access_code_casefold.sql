create unique index if not exists operator_access_codes_access_code_upper_uidx
  on public.operator_access_codes (upper(access_code));