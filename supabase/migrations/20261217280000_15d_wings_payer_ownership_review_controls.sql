-- A bank transaction name match is not proof that the declared payer owns the source account.
-- Capture a separate, append-only reviewer attestation before payer ownership can be asserted.
create table if not exists public.mission_payment_payer_ownership_reviews (
  id uuid primary key default gen_random_uuid(),
  mission_id text not null references public.missions(id),
  payment_evidence_id uuid not null references public.mission_payment_evidence(id),
  payer_subject_id uuid not null references public.identity_subjects(id),
  review_version integer not null check (review_version>0),
  status text not null check (status in ('VERIFIED','EXCEPTION','REJECTED')),
  verification_method text not null check (verification_method in (
    'BANK_ACCOUNT_OWNERSHIP_DOCUMENT','PROVIDER_ACCOUNT_OWNERSHIP','INDEPENDENT_BANK_CONFIRMATION'
  )),
  evidence_reference text not null,
  evidence_hash text,
  reviewer_actor_type text not null check (reviewer_actor_type='ICC_COMPLIANCE'),
  reviewer_actor_id text not null,
  created_at timestamptz not null default now(),
  unique(payment_evidence_id,review_version),
  check(evidence_hash is null or evidence_hash ~ '^[a-fA-F0-9]{64}$')
);
create index if not exists mission_payment_payer_ownership_latest_idx
  on public.mission_payment_payer_ownership_reviews(payment_evidence_id,review_version desc);
alter table public.mission_payment_payer_ownership_reviews enable row level security;
revoke all on public.mission_payment_payer_ownership_reviews from anon,authenticated;
grant select,insert on public.mission_payment_payer_ownership_reviews to service_role;

create or replace function private.reject_payer_ownership_review_mutation()
returns trigger language plpgsql set search_path=pg_catalog
as $function$ begin raise exception 'PAYER_OWNERSHIP_REVIEW_APPEND_ONLY'; end; $function$;
drop trigger if exists trg_payer_ownership_review_immutable on public.mission_payment_payer_ownership_reviews;
create trigger trg_payer_ownership_review_immutable
before update or delete on public.mission_payment_payer_ownership_reviews
for each row execute function private.reject_payer_ownership_review_mutation();

create or replace function public.record_mission_payment_payer_ownership_review(
  p_payment_evidence_id uuid,
  p_status text,
  p_verification_method text,
  p_evidence_reference text,
  p_evidence_hash text,
  p_actor_type text,
  p_actor_id text
)
returns jsonb language plpgsql set search_path=''
as $function$
declare
  v_evidence public.mission_payment_evidence%rowtype;
  v_declaration public.mission_payment_declarations%rowtype;
  v_subject uuid;
  v_version integer;
  v_id uuid;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_actor_type<>'ICC_COMPLIANCE' or nullif(btrim(p_actor_id),'') is null then raise exception 'ICC_REVIEWER_REQUIRED'; end if;
  if p_status not in ('VERIFIED','EXCEPTION','REJECTED') then raise exception 'INVALID_PAYER_OWNERSHIP_REVIEW_STATUS'; end if;
  if p_verification_method not in ('BANK_ACCOUNT_OWNERSHIP_DOCUMENT','PROVIDER_ACCOUNT_OWNERSHIP','INDEPENDENT_BANK_CONFIRMATION') then raise exception 'INVALID_PAYER_OWNERSHIP_METHOD'; end if;
  if nullif(btrim(p_evidence_reference),'') is null then raise exception 'PAYER_OWNERSHIP_EVIDENCE_REFERENCE_REQUIRED'; end if;
  if p_evidence_hash is not null and p_evidence_hash !~ '^[a-fA-F0-9]{64}$' then raise exception 'INVALID_PAYER_OWNERSHIP_EVIDENCE_HASH'; end if;

  select * into v_evidence from public.mission_payment_evidence where id=p_payment_evidence_id for share;
  if not found or v_evidence.evidence_leg<>'PAYMENT_TO_15D' then raise exception 'PAYMENT_EVIDENCE_NOT_FOUND'; end if;
  select * into v_declaration from public.mission_payment_declarations where id=v_evidence.declaration_id;
  if not found then raise exception 'PAYMENT_DECLARATION_NOT_FOUND'; end if;
  v_subject:=coalesce(v_declaration.expected_remitter_subject_id,v_declaration.expected_payer_subject_id);
  if v_evidence.payer_subject_id is distinct from v_subject then raise exception 'DECLARED_REMITTER_MISMATCH'; end if;

  perform pg_advisory_xact_lock(hashtextextended(p_payment_evidence_id::text,0));
  select coalesce(max(review_version),0)+1 into v_version
    from public.mission_payment_payer_ownership_reviews where payment_evidence_id=p_payment_evidence_id;
  insert into public.mission_payment_payer_ownership_reviews
    (mission_id,payment_evidence_id,payer_subject_id,review_version,status,verification_method,
     evidence_reference,evidence_hash,reviewer_actor_type,reviewer_actor_id)
  values
    (v_evidence.mission_id,p_payment_evidence_id,v_subject,v_version,p_status,p_verification_method,
     left(btrim(p_evidence_reference),240),p_evidence_hash,p_actor_type,p_actor_id)
  returning id into v_id;

  insert into public.mission_integrity_events
    (mission_id,domain,event_type,previous_status,new_status,actor_type,actor_id,reason_code,event_payload)
  values
    (v_evidence.mission_id,'PAYMENT','PAYER_OWNERSHIP_REVIEW_RECORDED',null,p_status,
     p_actor_type,p_actor_id,'PAYER_ACCOUNT_OWNERSHIP_REVIEW',
     jsonb_build_object('review_id',v_id,'payment_evidence_id',p_payment_evidence_id,
       'review_version',v_version,'verification_method',p_verification_method,'evidence_reference',left(p_evidence_reference,240)));

  return jsonb_build_object('success',true,'review_id',v_id,'payment_evidence_id',p_payment_evidence_id,
    'status',p_status,'review_version',v_version);
end;
$function$;
revoke all on function public.record_mission_payment_payer_ownership_review(uuid,text,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.record_mission_payment_payer_ownership_review(uuid,text,text,text,text,text,text) to service_role;

drop trigger if exists trg_integrity_dirty_payer_ownership_reviews on public.mission_payment_payer_ownership_reviews;
create trigger trg_integrity_dirty_payer_ownership_reviews
after insert on public.mission_payment_payer_ownership_reviews
for each row execute function private.mark_mission_integrity_dirty();
