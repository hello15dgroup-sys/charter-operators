ALTER TABLE public.operators
  ADD COLUMN IF NOT EXISTS academic_score integer,
  ADD COLUMN IF NOT EXISTS academic_status text NOT NULL DEFAULT 'NOT_STARTED',
  ADD COLUMN IF NOT EXISTS academic_completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS academic_assessment_version text;

ALTER TABLE public.operators
  ADD CONSTRAINT operators_academic_score_range_chk
    CHECK (academic_score IS NULL OR academic_score BETWEEN 0 AND 100),
  ADD CONSTRAINT operators_academic_status_chk
    CHECK (academic_status IN ('NOT_STARTED','RETRY_REQUIRED','PASSED'));

ALTER TABLE public.operator_integrity_history
  ADD COLUMN IF NOT EXISTS academic_score integer;

CREATE TABLE IF NOT EXISTS public.operator_academy_assessment_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operator_id uuid NOT NULL REFERENCES public.operators(id) ON DELETE RESTRICT,
  organisation_id text NOT NULL REFERENCES public.organisations(id) ON DELETE RESTRICT,
  submitted_by_user_id text NOT NULL REFERENCES public.operator_users(id) ON DELETE RESTRICT,
  assessment_version text NOT NULL,
  attempt_number integer NOT NULL CHECK (attempt_number > 0),
  question_count integer NOT NULL CHECK (question_count > 0),
  correct_answers integer NOT NULL CHECK (correct_answers BETWEEN 0 AND question_count),
  score integer NOT NULL CHECK (score BETWEEN 0 AND 100),
  passed boolean NOT NULL,
  answers jsonb NOT NULL,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT operator_academy_attempt_score_consistency_chk
    CHECK (score = round((correct_answers::numeric * 100) / question_count)::integer),
  CONSTRAINT operator_academy_attempt_pass_consistency_chk
    CHECK (passed = (score >= 80)),
  CONSTRAINT operator_academy_attempt_number_unique
    UNIQUE (operator_id, assessment_version, attempt_number),
  CONSTRAINT operator_academy_attempt_idempotency_unique
    UNIQUE (operator_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS operator_academy_attempts_org_created_idx
  ON public.operator_academy_assessment_attempts (organisation_id, created_at DESC);

ALTER TABLE public.operator_academy_assessment_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.operator_academy_assessment_attempts FROM anon, authenticated, PUBLIC;
GRANT SELECT, INSERT ON TABLE public.operator_academy_assessment_attempts TO service_role;

CREATE OR REPLACE FUNCTION public.prevent_operator_academy_attempt_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
BEGIN
  RAISE EXCEPTION 'Operator Academy assessment attempts are append-only.';
END;
$function$;

DROP TRIGGER IF EXISTS trg_operator_academy_attempts_append_only
  ON public.operator_academy_assessment_attempts;
CREATE TRIGGER trg_operator_academy_attempts_append_only
  BEFORE UPDATE OR DELETE ON public.operator_academy_assessment_attempts
  FOR EACH ROW EXECUTE FUNCTION public.prevent_operator_academy_attempt_mutation();

CREATE OR REPLACE FUNCTION public.calculate_oii_score(
  p_permit integer, p_aircraft integer, p_crew integer,
  p_payment integer, p_aborts integer, p_academic integer
)
RETURNS integer
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO ''
AS $function$
DECLARE
  v_weighted numeric;
  v_deductions integer;
  v_final integer;
BEGIN
  IF p_permit IS NULL OR p_aircraft IS NULL OR p_crew IS NULL
     OR p_payment IS NULL OR p_academic IS NULL THEN
    RETURN NULL;
  END IF;
  IF p_permit NOT BETWEEN 0 AND 100 OR p_aircraft NOT BETWEEN 0 AND 100
     OR p_crew NOT BETWEEN 0 AND 100 OR p_payment NOT BETWEEN 0 AND 100
     OR p_academic NOT BETWEEN 0 AND 100 THEN
    RAISE EXCEPTION 'OII factor scores must be between 0 and 100.';
  END IF;
  v_weighted :=
      (p_permit * 0.27) + (p_aircraft * 0.27)
    + (p_crew * 0.225) + (p_payment * 0.135)
    + (p_academic * 0.10);
  v_deductions := COALESCE(p_aborts, 0) * 15;
  v_final := round(v_weighted)::integer - v_deductions;
  RETURN greatest(0, least(100, v_final));
END;
$function$;

CREATE OR REPLACE FUNCTION public.trg_enforce_operator_governance()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
DECLARE
  v_calc_score integer;
  v_band text;
BEGIN
  v_calc_score := public.calculate_oii_score(
    NEW.permit_compliance, NEW.aircraft_compliance,
    NEW.crew_compliance, NEW.payment_compliance,
    NEW.abort_count, NEW.academic_score
  );
  NEW.integrity_index := v_calc_score;
  v_band := public.derive_score_band(v_calc_score);
  NEW.score_band := v_band;
  IF v_calc_score IS NULL THEN
    NEW.last_integrity_update := NULL;
  ELSE
    NEW.last_integrity_update := now();
    IF v_calc_score < 60 THEN
      NEW.role_state := 'Dormant';
      NEW.score_band := 'SUSPENDED';
      NEW.is_frozen := TRUE;
      NEW.freeze_reason := 'INTEGRITY_BREACH: Score dropped below 60 minimum threshold';
    END IF;
  END IF;
  IF COALESCE(NEW.abort_count, 0) >= 2
     AND COALESCE(NEW.abort_credits, 0) <= 0
     AND NEW.role_state = 'PA-1' THEN
    NEW.role_state := 'Dormant';
    NEW.freeze_reason := 'SAFETY_RULE: 2 PA-1 aborts without redemption credits';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS a_trg_operator_governance_eval ON public.operators;
CREATE TRIGGER a_trg_operator_governance_eval
  BEFORE INSERT OR UPDATE OF permit_compliance, crew_compliance,
    aircraft_compliance, payment_compliance, abort_count, role_state, academic_score
  ON public.operators
  FOR EACH ROW EXECUTE FUNCTION public.trg_enforce_operator_governance();

CREATE OR REPLACE FUNCTION public.trg_record_operator_integrity_history()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
DECLARE
  v_previous_score integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_previous_score := NULL;
  ELSE
    IF OLD.integrity_index IS NOT DISTINCT FROM NEW.integrity_index
       AND OLD.academic_score IS NOT DISTINCT FROM NEW.academic_score THEN
      RETURN NEW;
    END IF;
    v_previous_score := OLD.integrity_index;
  END IF;
  INSERT INTO public.operator_integrity_history (
    operator_id, previous_score, new_score, score_band,
    permit_compliance, crew_compliance, aircraft_compliance,
    payment_compliance, academic_score, risk_flags, calculation_hash
  )
  VALUES (
    NEW.id, v_previous_score, NEW.integrity_index, NEW.score_band,
    NEW.permit_compliance, NEW.crew_compliance, NEW.aircraft_compliance,
    NEW.payment_compliance, NEW.academic_score,
    CASE WHEN NEW.score_band IN ('WATCHLIST','RESTRICTED','SUSPENDED')
      THEN 'ELEVATED_RISK' ELSE 'NORMAL' END,
    md5(concat(NEW.id, NEW.integrity_index, NEW.academic_score, clock_timestamp()))
  );
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_operator_integrity_history ON public.operators;
CREATE TRIGGER trg_operator_integrity_history
  AFTER INSERT OR UPDATE OF permit_compliance, crew_compliance,
    aircraft_compliance, payment_compliance, abort_count, role_state,
    academic_score, integrity_index
  ON public.operators
  FOR EACH ROW EXECUTE FUNCTION public.trg_record_operator_integrity_history();

CREATE OR REPLACE FUNCTION public.operator_is_orm_eligible(p_operator_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.operators o
    JOIN public.orm_operator_document_readiness dr ON dr.operator_uuid = o.id
    WHERE o.id = p_operator_id
      AND o.is_verified IS TRUE AND o.compliance_status = 'VERIFIED'
      AND o.permit_compliance IS NOT NULL AND o.aircraft_compliance IS NOT NULL
      AND o.crew_compliance IS NOT NULL AND o.payment_compliance IS NOT NULL
      AND o.academic_status = 'PASSED' AND o.academic_score IS NOT NULL
      AND o.integrity_index IS NOT NULL AND o.integrity_index >= 60
      AND o.score_band <> 'SUSPENDED' AND o.status = 'ACTIVE'
      AND o.is_active IS TRUE AND o.is_frozen IS FALSE
      AND (o.cooldown_until IS NULL OR o.cooldown_until <= now())
      AND dr.document_readiness = 'READY'
      AND dr.mandatory_documents_required > 0
      AND dr.mandatory_documents_satisfied >= dr.mandatory_documents_required
      AND EXISTS (
        SELECT 1 FROM public.operator_base_locations bl
        WHERE bl.operator_id = o.id AND bl.verification_status = 'VERIFIED'
          AND bl.is_primary IS TRUE AND bl.effective_from <= now()
          AND (bl.effective_until IS NULL OR bl.effective_until > now())
      )
      AND public.operator_has_orm_maintenance_ready_aircraft(o.operator_id) IS TRUE
  );
$function$;

CREATE OR REPLACE FUNCTION public.record_operator_academy_assessment_attempt(
  p_operator_id uuid, p_organisation_id text, p_user_id text,
  p_assessment_version text, p_question_count integer,
  p_correct_answers integer, p_score integer, p_passed boolean,
  p_answers jsonb, p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_attempt_number integer;
  v_existing public.operator_academy_assessment_attempts%ROWTYPE;
  v_academic_score integer;
BEGIN
  IF p_question_count IS NULL OR p_question_count <= 0
     OR p_correct_answers IS NULL OR p_correct_answers < 0 OR p_correct_answers > p_question_count
     OR p_score IS NULL OR p_score <> round((p_correct_answers::numeric * 100) / p_question_count)::integer
     OR p_passed IS DISTINCT FROM (p_score >= 80)
     OR jsonb_typeof(p_answers) <> 'array'
     OR jsonb_array_length(p_answers) <> p_question_count
     OR length(coalesce(p_assessment_version, '')) = 0
     OR length(coalesce(p_idempotency_key, '')) < 12 THEN
    RAISE EXCEPTION 'Invalid Academy assessment submission.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.organisations org
    JOIN public.organisation_memberships membership ON membership.organisation_id = org.id
    WHERE org.id = p_organisation_id AND org.orm_operator_id = p_operator_id
      AND membership.user_id = p_user_id AND membership.status = 'ACTIVE'
  ) THEN
    RAISE EXCEPTION 'Active operator organisation membership and ORM identity link are required.';
  END IF;
  SELECT academic_score INTO v_academic_score
  FROM public.operators WHERE id = p_operator_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ORM operator identity not found.'; END IF;
  SELECT * INTO v_existing FROM public.operator_academy_assessment_attempts
  WHERE operator_id = p_operator_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    RETURN jsonb_build_object('status','REPLAYED','attempt_id',v_existing.id,
      'attempt_number',v_existing.attempt_number,'score',v_existing.score,'passed',v_existing.passed);
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.operator_academy_assessment_attempts
    WHERE operator_id = p_operator_id AND assessment_version = p_assessment_version AND passed IS TRUE
  ) THEN
    RETURN jsonb_build_object('status','ALREADY_PASSED','academic_score',v_academic_score);
  END IF;
  SELECT coalesce(max(attempt_number), 0) + 1 INTO v_attempt_number
  FROM public.operator_academy_assessment_attempts
  WHERE operator_id = p_operator_id AND assessment_version = p_assessment_version;
  INSERT INTO public.operator_academy_assessment_attempts (
    operator_id, organisation_id, submitted_by_user_id, assessment_version,
    attempt_number, question_count, correct_answers, score, passed, answers, idempotency_key
  ) VALUES (
    p_operator_id, p_organisation_id, p_user_id, p_assessment_version,
    v_attempt_number, p_question_count, p_correct_answers, p_score, p_passed, p_answers, p_idempotency_key
  );
  IF p_passed THEN
    UPDATE public.operators SET academic_score = p_score, academic_status = 'PASSED',
      academic_completed_at = now(), academic_assessment_version = p_assessment_version,
      updated_at = now() WHERE id = p_operator_id;
  ELSE
    UPDATE public.operators SET academic_status = 'RETRY_REQUIRED', updated_at = now()
    WHERE id = p_operator_id AND academic_status <> 'PASSED';
  END IF;
  RETURN jsonb_build_object('status', CASE WHEN p_passed THEN 'PASSED' ELSE 'RETRY_REQUIRED' END,
    'attempt_number',v_attempt_number,'score',p_score,'passed',p_passed,
    'academic_score',CASE WHEN p_passed THEN p_score ELSE v_academic_score END);
END;
$function$;

REVOKE ALL ON FUNCTION public.record_operator_academy_assessment_attempt(
  uuid,text,text,text,integer,integer,integer,boolean,jsonb,text
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_operator_academy_assessment_attempt(
  uuid,text,text,text,integer,integer,integer,boolean,jsonb,text
) TO service_role;
