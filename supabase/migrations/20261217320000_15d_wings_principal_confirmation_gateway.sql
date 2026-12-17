-- 15D Wings™ one-time independent principal confirmation gateway.
-- The bearer token is stored only as a SHA-256 hash. The invitation is bound
-- to a snapshot of the agreement/payment declaration and cannot survive edits.

create table if not exists public.mission_principal_confirmation_invitations (
  id uuid primary key default gen_random_uuid(),
  mission_id text not null references public.missions(id),
  engagement_id uuid references public.mission_commercial_engagements(id),
  payment_declaration_id uuid references public.mission_payment_declarations(id),
  principal_subject_id uuid not null references public.identity_subjects(id),
  recipient_email_hash text not null check (recipient_email_hash ~ '^[a-fA-F0-9]{64}$'),
  contact_source text not null check (contact_source in ('INDEPENDENTLY_SOURCED','PREVIOUSLY_VERIFIED')),
  contact_reference_hash text not null check (contact_reference_hash ~ '^[a-fA-F0-9]{64}$'),
  contact_evidence_reference text not null,
  token_hash text not null unique check (token_hash ~ '^[a-fA-F0-9]{64}$'),
  snapshot_hash text not null check (snapshot_hash ~ '^[a-fA-F0-9]{64}$'),
  status text not null default 'ISSUED'
    check (status in ('ISSUED','CONFIRMED','DISPUTED','EXPIRED','REVOKED')),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_by_auth_user_id uuid references auth.users(id),
  created_at timestamptz not null default now(),
  check (engagement_id is not null or payment_declaration_id is not null),
  check (expires_at > created_at)
);

create index if not exists mission_principal_confirmation_invites_mission_idx
  on public.mission_principal_confirmation_invitations (mission_id,status,expires_at desc);
create index if not exists mission_principal_confirmation_invites_engagement_idx
  on public.mission_principal_confirmation_invitations (engagement_id,status,created_at desc)
  where engagement_id is not null;
create index if not exists mission_principal_confirmation_invites_declaration_idx
  on public.mission_principal_confirmation_invitations (payment_declaration_id,status,created_at desc)
  where payment_declaration_id is not null;

create table if not exists public.mission_principal_confirmation_events (
  id uuid primary key default gen_random_uuid(),
  invitation_id uuid not null references public.mission_principal_confirmation_invitations(id),
  mission_id text not null references public.missions(id),
  event_type text not null,
  previous_status text,
  new_status text,
  actor_type text not null,
  actor_id text,
  reason_code text,
  event_metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists mission_principal_confirmation_events_invite_idx
  on public.mission_principal_confirmation_events (invitation_id,created_at desc);

alter table public.mission_principal_confirmation_invitations enable row level security;
alter table public.mission_principal_confirmation_events enable row level security;
revoke all on public.mission_principal_confirmation_invitations,
  public.mission_principal_confirmation_events from public,anon,authenticated;
grant select,insert,update on public.mission_principal_confirmation_invitations to service_role;
grant select,insert on public.mission_principal_confirmation_events to service_role;

create or replace function private.reject_principal_confirmation_event_mutation()
returns trigger
language plpgsql
set search_path=''
as $function$
begin
  raise exception 'PRINCIPAL_CONFIRMATION_EVENT_APPEND_ONLY';
end;
$function$;

drop trigger if exists trg_principal_confirmation_events_immutable on public.mission_principal_confirmation_events;
create trigger trg_principal_confirmation_events_immutable
before update or delete on public.mission_principal_confirmation_events
for each row execute function private.reject_principal_confirmation_event_mutation();

create or replace function private.guard_principal_confirmation_invitation_update()
returns trigger
language plpgsql
set search_path=''
as $function$
begin
  if row(new.id,new.mission_id,new.engagement_id,new.payment_declaration_id,new.principal_subject_id,
         new.recipient_email_hash,new.contact_source,new.contact_reference_hash,new.contact_evidence_reference,
         new.token_hash,new.snapshot_hash,new.expires_at,new.created_by_auth_user_id,new.created_at)
     is distinct from
     row(old.id,old.mission_id,old.engagement_id,old.payment_declaration_id,old.principal_subject_id,
         old.recipient_email_hash,old.contact_source,old.contact_reference_hash,old.contact_evidence_reference,
         old.token_hash,old.snapshot_hash,old.expires_at,old.created_by_auth_user_id,old.created_at) then
    raise exception 'PRINCIPAL_CONFIRMATION_INVITATION_IMMUTABLE_FIELDS';
  end if;
  return new;
end;
$function$;

drop trigger if exists trg_principal_confirmation_invitation_guard on public.mission_principal_confirmation_invitations;
create trigger trg_principal_confirmation_invitation_guard
before update on public.mission_principal_confirmation_invitations
for each row execute function private.guard_principal_confirmation_invitation_update();

create or replace function private.record_principal_confirmation_invitation_event()
returns trigger
language plpgsql
set search_path=''
as $function$
begin
  insert into public.mission_principal_confirmation_events
    (invitation_id,mission_id,event_type,previous_status,new_status,actor_type,actor_id,reason_code,event_metadata)
  values
    (new.id,new.mission_id,
     case when tg_op='INSERT' then 'INVITATION_ISSUED' else 'INVITATION_STATUS_CHANGED' end,
     case when tg_op='INSERT' then null else old.status end,
     new.status,
     case when tg_op='INSERT' then 'ICC' else 'SYSTEM' end,
     case when tg_op='INSERT' then coalesce(new.created_by_auth_user_id::text,'') else 'PRINCIPAL_CONFIRMATION_GATEWAY' end,
     case when tg_op='INSERT' then 'INDEPENDENT_CONTACT_CONFIRMED_BY_ICC' else 'INVITATION_LIFECYCLE' end,
     jsonb_build_object('engagement_id',new.engagement_id,'payment_declaration_id',new.payment_declaration_id,
       'principal_subject_id',new.principal_subject_id,'expires_at',new.expires_at));
  return new;
end;
$function$;

drop trigger if exists trg_record_principal_confirmation_invitation_event on public.mission_principal_confirmation_invitations;
create trigger trg_record_principal_confirmation_invitation_event
after insert or update of status on public.mission_principal_confirmation_invitations
for each row execute function private.record_principal_confirmation_invitation_event();

create or replace function public.create_mission_principal_confirmation_invitation(
  p_mission_id text,
  p_engagement_id uuid,
  p_payment_declaration_id uuid,
  p_principal_subject_id uuid,
  p_recipient_email_hash text,
  p_contact_source text,
  p_contact_reference_hash text,
  p_contact_evidence_reference text,
  p_token_hash text,
  p_expires_at timestamptz,
  p_created_by_auth_user_id uuid
)
returns jsonb
language plpgsql
set search_path=''
as $function$
declare
  v_engagement public.mission_commercial_engagements%rowtype;
  v_declaration public.mission_payment_declarations%rowtype;
  v_snapshot jsonb;
  v_snapshot_hash text;
  v_invitation public.mission_principal_confirmation_invitations%rowtype;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if nullif(btrim(p_mission_id),'') is null or p_principal_subject_id is null
     or (p_engagement_id is null and p_payment_declaration_id is null) then
    raise exception 'PRINCIPAL_CONFIRMATION_SCOPE_REQUIRED';
  end if;
  if p_contact_source is null or p_contact_source not in ('INDEPENDENTLY_SOURCED','PREVIOUSLY_VERIFIED') then
    raise exception 'INDEPENDENT_PRINCIPAL_CONTACT_REQUIRED';
  end if;
  if coalesce(p_recipient_email_hash,'') !~ '^[a-fA-F0-9]{64}$'
     or coalesce(p_contact_reference_hash,'') !~ '^[a-fA-F0-9]{64}$'
     or coalesce(p_token_hash,'') !~ '^[a-fA-F0-9]{64}$'
     or nullif(btrim(p_contact_evidence_reference),'') is null then
    raise exception 'PRINCIPAL_CONFIRMATION_EVIDENCE_REQUIRED';
  end if;
  if p_expires_at is null or p_expires_at<=now() or p_expires_at>now()+interval '48 hours' then
    raise exception 'PRINCIPAL_CONFIRMATION_EXPIRY_INVALID';
  end if;

  -- Serialize invitation issue/consume operations for the same mission scope.
  perform pg_advisory_xact_lock(hashtextextended(
    'principal-confirmation:'||p_mission_id||':'||coalesce(p_engagement_id::text,'')||':'||coalesce(p_payment_declaration_id::text,''),0
  ));

  if p_engagement_id is not null then
    select * into v_engagement from public.mission_commercial_engagements
    where id=p_engagement_id and mission_id=p_mission_id and principal_subject_id=p_principal_subject_id
    for update;
    if not found or v_engagement.status in ('REJECTED','REVOKED','EXPIRED','SUPERSEDED','CONFLICT') then
      raise exception 'COMMERCIAL_ENGAGEMENT_NOT_CONFIRMABLE';
    end if;
  end if;

  if p_payment_declaration_id is not null then
    select * into v_declaration from public.mission_payment_declarations
    where id=p_payment_declaration_id and mission_id=p_mission_id and principal_subject_id=p_principal_subject_id
    for update;
    if not found or v_declaration.declaration_status in ('REVOKED','SUPERSEDED','EXCEPTION') then
      raise exception 'PAYMENT_DECLARATION_NOT_CONFIRMABLE';
    end if;
  end if;

  if not exists (
    select 1 from public.mission_party_roles
    where mission_id=p_mission_id and subject_id=p_principal_subject_id and party_role='PRINCIPAL'
  ) then raise exception 'MISSION_PRINCIPAL_PARTY_REQUIRED'; end if;

  v_snapshot := jsonb_build_object(
    'engagement',case when p_engagement_id is null then null else jsonb_build_object(
      'id',v_engagement.id,'mission_id',v_engagement.mission_id,'principal_subject_id',v_engagement.principal_subject_id,
      'status',v_engagement.status,'principal_confirmation_status',v_engagement.principal_confirmation_status,
      'signatory_authority_status',v_engagement.signatory_authority_status,
      'agreement_type',v_engagement.agreement_type,'agreement_version',v_engagement.agreement_version,
      'document_sha256',v_engagement.document_sha256,'external_agreement_reference',v_engagement.external_agreement_reference,
      'terms_snapshot',v_engagement.terms_snapshot,'signed_at',v_engagement.signed_at,
      'effective_from',v_engagement.effective_from,'effective_until',v_engagement.effective_until,'version',v_engagement.version
    ) end,
    'payment_declaration',case when p_payment_declaration_id is null then null else jsonb_build_object(
      'id',v_declaration.id,'mission_id',v_declaration.mission_id,'principal_subject_id',v_declaration.principal_subject_id,
      'expected_payer_subject_id',v_declaration.expected_payer_subject_id,
      'expected_remitter_subject_id',v_declaration.expected_remitter_subject_id,
      'expected_recipient_subject_id',v_declaration.expected_recipient_subject_id,
      'declaration_status',v_declaration.declaration_status,
      'funding_method',v_declaration.funding_method,'payer_relationship',v_declaration.payer_relationship,
      'third_party_reason',v_declaration.third_party_reason,'collection_channel',v_declaration.collection_channel,
      'expected_amount',v_declaration.expected_amount,'currency_code',v_declaration.currency_code,
      'declaration_snapshot',v_declaration.declaration_snapshot,'version',v_declaration.version
    ) end
  );
  v_snapshot_hash := encode(extensions.digest(convert_to(v_snapshot::text,'UTF8'),'sha256'),'hex');

  update public.mission_principal_confirmation_invitations
  set status='REVOKED',consumed_at=now()
  where status='ISSUED' and expires_at>now()
    and ((p_engagement_id is not null and engagement_id=p_engagement_id)
      or (p_payment_declaration_id is not null and payment_declaration_id=p_payment_declaration_id));

  insert into public.mission_principal_confirmation_invitations
    (mission_id,engagement_id,payment_declaration_id,principal_subject_id,recipient_email_hash,
     contact_source,contact_reference_hash,contact_evidence_reference,token_hash,snapshot_hash,
     status,expires_at,created_by_auth_user_id)
  values
    (p_mission_id,p_engagement_id,p_payment_declaration_id,p_principal_subject_id,p_recipient_email_hash,
     p_contact_source,p_contact_reference_hash,left(p_contact_evidence_reference,500),p_token_hash,v_snapshot_hash,
     'ISSUED',p_expires_at,p_created_by_auth_user_id)
  returning * into v_invitation;

  return jsonb_build_object('success',true,'invitation_id',v_invitation.id,'expires_at',v_invitation.expires_at,'status',v_invitation.status);
end;
$function$;

create or replace function public.consume_mission_principal_confirmation_invitation(
  p_token_hash text,
  p_decision text
)
returns jsonb
language plpgsql
set search_path=''
as $function$
declare
  v_invitation public.mission_principal_confirmation_invitations%rowtype;
  v_engagement public.mission_commercial_engagements%rowtype;
  v_declaration public.mission_payment_declarations%rowtype;
  v_snapshot jsonb;
  v_snapshot_hash text;
  v_result text;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_decision is null or p_decision not in ('CONFIRM','DISPUTE') then raise exception 'INVALID_PRINCIPAL_CONFIRMATION_DECISION'; end if;

  -- Read scope first, then take the same advisory lock as invitation issuance
  -- before locking either the invitation or the underlying mission records.
  select * into v_invitation from public.mission_principal_confirmation_invitations
  where token_hash=p_token_hash;
  if not found then raise exception 'PRINCIPAL_CONFIRMATION_INVITATION_NOT_FOUND'; end if;
  perform pg_advisory_xact_lock(hashtextextended(
    'principal-confirmation:'||v_invitation.mission_id||':'||coalesce(v_invitation.engagement_id::text,'')||':'||coalesce(v_invitation.payment_declaration_id::text,''),0
  ));
  select * into v_invitation from public.mission_principal_confirmation_invitations
  where id=v_invitation.id for update;
  if not found then raise exception 'PRINCIPAL_CONFIRMATION_INVITATION_NOT_FOUND'; end if;
  if v_invitation.status<>'ISSUED' then raise exception 'PRINCIPAL_CONFIRMATION_INVITATION_ALREADY_USED'; end if;
  if v_invitation.expires_at<=now() then
    update public.mission_principal_confirmation_invitations set status='EXPIRED',consumed_at=now() where id=v_invitation.id;
    return jsonb_build_object('success',false,'status','EXPIRED','reason','INVITATION_EXPIRED');
  end if;

  if v_invitation.engagement_id is not null then
    select * into v_engagement from public.mission_commercial_engagements where id=v_invitation.engagement_id for share;
    if not found then raise exception 'COMMERCIAL_ENGAGEMENT_NOT_FOUND'; end if;
  end if;
  if v_invitation.payment_declaration_id is not null then
    select * into v_declaration from public.mission_payment_declarations where id=v_invitation.payment_declaration_id for share;
    if not found then raise exception 'PAYMENT_DECLARATION_NOT_FOUND'; end if;
  end if;

  v_snapshot := jsonb_build_object(
    'engagement',case when v_invitation.engagement_id is null then null else jsonb_build_object(
      'id',v_engagement.id,'mission_id',v_engagement.mission_id,'principal_subject_id',v_engagement.principal_subject_id,
      'agreement_type',v_engagement.agreement_type,'agreement_version',v_engagement.agreement_version,
      'document_sha256',v_engagement.document_sha256,'external_agreement_reference',v_engagement.external_agreement_reference,
      'terms_snapshot',v_engagement.terms_snapshot,'signed_at',v_engagement.signed_at,
      'effective_from',v_engagement.effective_from,'effective_until',v_engagement.effective_until,'version',v_engagement.version
    ) end,
    'payment_declaration',case when v_invitation.payment_declaration_id is null then null else jsonb_build_object(
      'id',v_declaration.id,'mission_id',v_declaration.mission_id,'principal_subject_id',v_declaration.principal_subject_id,
      'expected_payer_subject_id',v_declaration.expected_payer_subject_id,
      'expected_remitter_subject_id',v_declaration.expected_remitter_subject_id,
      'expected_recipient_subject_id',v_declaration.expected_recipient_subject_id,
      'funding_method',v_declaration.funding_method,'payer_relationship',v_declaration.payer_relationship,
      'third_party_reason',v_declaration.third_party_reason,'collection_channel',v_declaration.collection_channel,
      'expected_amount',v_declaration.expected_amount,'currency_code',v_declaration.currency_code,
      'declaration_snapshot',v_declaration.declaration_snapshot,'version',v_declaration.version
    ) end
  );
  v_snapshot_hash := encode(extensions.digest(convert_to(v_snapshot::text,'UTF8'),'sha256'),'hex');

  if v_snapshot_hash<>v_invitation.snapshot_hash then
    update public.mission_principal_confirmation_invitations set status='EXPIRED',consumed_at=now() where id=v_invitation.id;
    return jsonb_build_object('success',false,'status','EXPIRED','reason','MISSION_TERMS_CHANGED_AFTER_INVITATION');
  end if;

  v_result := case when p_decision='CONFIRM' then 'CONFIRMED' else 'DISPUTED' end;

  if v_invitation.engagement_id is not null then
    insert into public.mission_commercial_engagement_confirmations
      (engagement_id,mission_id,confirmation_method,contact_source,contact_reference_hash,
       confirmation_result,authority_result,evidence_reference,verified_by_actor_type,verified_by_actor_id)
    values
      (v_engagement.id,v_invitation.mission_id,'INDEPENDENT_EMAIL',v_invitation.contact_source,
       v_invitation.contact_reference_hash,v_result,'PENDING',
       'PRINCIPAL_INVITATION:'||v_invitation.id::text||':'||v_invitation.contact_evidence_reference,
       'PRINCIPAL_PORTAL',v_invitation.principal_subject_id::text);

    update public.mission_commercial_engagements
    set status=case when p_decision='CONFIRM' then 'PENDING_AUTHORITY_REVIEW' else 'CONFLICT' end,
        principal_confirmation_status=case when p_decision='CONFIRM' then 'CONFIRMED' else 'DISPUTED' end,
        principal_confirmed_at=case when p_decision='CONFIRM' then now() else principal_confirmed_at end,
        updated_at=now()
    where id=v_engagement.id;
  end if;

  if v_invitation.payment_declaration_id is not null then
    insert into public.mission_payment_declaration_confirmations
      (declaration_id,mission_id,confirmation_method,contact_source,contact_reference_hash,
       confirmation_result,evidence_reference,verified_by_actor_type,verified_by_actor_id)
    values
      (v_declaration.id,v_invitation.mission_id,'INDEPENDENT_EMAIL',v_invitation.contact_source,
       v_invitation.contact_reference_hash,v_result,
       'PRINCIPAL_INVITATION:'||v_invitation.id::text||':'||v_invitation.contact_evidence_reference,
       'PRINCIPAL_PORTAL',v_invitation.principal_subject_id::text);

    update public.mission_payment_declarations
    set declaration_status=case when p_decision='CONFIRM' then 'CONFIRMED' else 'EXCEPTION' end,
        confirmed_at=case when p_decision='CONFIRM' then now() else confirmed_at end,
        updated_at=now()
    where id=v_declaration.id;
  end if;

  update public.mission_principal_confirmation_invitations
  set status=case when p_decision='CONFIRM' then 'CONFIRMED' else 'DISPUTED' end,
      consumed_at=now()
  where id=v_invitation.id;

  return jsonb_build_object('success',true,'status',v_result,'mission_id',v_invitation.mission_id,
    'engagement_id',v_invitation.engagement_id,'payment_declaration_id',v_invitation.payment_declaration_id);
end;
$function$;

revoke all on function public.create_mission_principal_confirmation_invitation(text,uuid,uuid,uuid,text,text,text,text,text,timestamptz,uuid) from public,anon,authenticated;
grant execute on function public.create_mission_principal_confirmation_invitation(text,uuid,uuid,uuid,text,text,text,text,text,timestamptz,uuid) to service_role;
revoke all on function public.consume_mission_principal_confirmation_invitation(text,text) from public,anon,authenticated;
grant execute on function public.consume_mission_principal_confirmation_invitation(text,text) to service_role;
