alter table public.mission_intelligence_assessments add column if not exists crew_snapshot jsonb not null default '{}'::jsonb;
