alter table public.mission_backup_heartbeat_events
  drop constraint if exists mission_backup_heartbeat_events_event_type_check;
alter table public.mission_backup_heartbeat_events
  add constraint mission_backup_heartbeat_events_event_type_check
  check (event_type = any (array[
    'HEARTBEAT_QUEUED','HEARTBEAT_ESCALATED','HEARTBEAT_SENT',
    'HOT_READY','NOT_READY','HEARTBEAT_TIMEOUT','MARKED_UNAVAILABLE',
    'PROMOTED','PROMOTED_TO_PRIMARY','PAUSED',
    'HEARTBEAT_AVAILABILITY_CONFIRMED','HEARTBEAT_AVAILABILITY_CONFLICT',
    'ACK_CLICKED','AUDIO_UNLOCKED','AUDIO_FIRED','SPEECH_FIRED',
    'PUSH_RECEIVED','PUSH_SENT','EMAIL_SENT','FAILOVER_TRIGGERED','FAILOVER_BLOCKED'
  ]::text[]));

alter table public.mission_backup_heartbeat_outbox
  drop constraint if exists mission_backup_heartbeat_outbox_event_type_check;
alter table public.mission_backup_heartbeat_outbox
  add constraint mission_backup_heartbeat_outbox_event_type_check
  check (event_type = any (array[
    'BACKUP_HEARTBEAT_REQUESTED',
    'MISSION_AVAILABILITY_HEARTBEAT_REQUESTED',
    'MISSION_AVAILABILITY_HEARTBEAT_ESCALATED'
  ]::text[]));

alter table public.mission_heartbeats
  drop constraint if exists mission_heartbeats_response_value_check;
alter table public.mission_heartbeats
  add constraint mission_heartbeats_response_value_check
  check (response_value is null or response_value = any (array[
    'HOT_READY','NOT_READY','AVAILABLE','SOFT_HELD','COMMITTED_ELSEWHERE','UNAVAILABLE'
  ]::text[]));
