-- The canonical quote-to-mission synchronisation trigger already exists as
-- trg_sync_operator_quotes_to_missions. Remove the duplicate added during
-- initial integration so each quote event updates the mission exactly once.
drop trigger if exists trg_sync_mission_selected_operator_quote on public.operator_quotes;
