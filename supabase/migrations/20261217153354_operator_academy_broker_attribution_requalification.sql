DROP TRIGGER IF EXISTS trg_operator_broker_attribution_qualification ON public.operators;
CREATE TRIGGER trg_operator_broker_attribution_qualification
AFTER INSERT OR UPDATE OF
  is_verified,
  compliance_status,
  permit_compliance,
  aircraft_compliance,
  crew_compliance,
  payment_compliance,
  academic_score,
  academic_status,
  integrity_index,
  score_band,
  status,
  is_active,
  is_frozen,
  cooldown_until,
  onboarded_by_broker_id
ON public.operators
FOR EACH ROW
EXECUTE FUNCTION public.try_qualify_broker_operator_attribution_trigger();