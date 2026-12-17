insert into public.mtleg_payment_method_config(method_code,enabled,provider_code,currency_code,processing_rate,public_instructions)
values
 ('BANK_TRANSFER_USD',false,'MANUAL','USD',0,'{}'::jsonb),
 ('BANK_TRANSFER_NGN',false,'MANUAL','NGN',0,'{}'::jsonb),
 ('USDT',false,'MANUAL','USDT',0,'{}'::jsonb),
 ('CARD',false,null,'USD',0,'{}'::jsonb)
on conflict(method_code) do nothing;
