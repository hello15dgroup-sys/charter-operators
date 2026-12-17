CREATE OR REPLACE FUNCTION public.operator_is_orm_eligible(p_operator_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.operators o
    JOIN public.orm_operator_document_readiness dr ON dr.operator_uuid = o.id
    WHERE o.id = p_operator_id
      AND o.is_verified IS TRUE
      AND o.compliance_status = 'VERIFIED'
      AND o.permit_compliance IS NOT NULL
      AND o.aircraft_compliance IS NOT NULL
      AND o.crew_compliance IS NOT NULL
      AND o.payment_compliance IS NOT NULL
      AND o.academic_status = 'PASSED'
      AND o.academic_score IS NOT NULL
      AND o.integrity_index IS NOT NULL
      AND o.integrity_index >= 60
      AND o.score_band <> 'SUSPENDED'
      AND o.status = 'ACTIVE'
      AND o.is_active IS TRUE
      AND o.is_frozen IS FALSE
      AND (o.cooldown_until IS NULL OR o.cooldown_until <= now())
      AND dr.document_readiness = 'READY'
      AND dr.mandatory_documents_required > 0
      AND dr.mandatory_documents_satisfied >= dr.mandatory_documents_required
      AND EXISTS (
        SELECT 1 FROM public.operator_base_locations bl
        WHERE bl.operator_id = o.id
          AND bl.verification_status = 'VERIFIED'
          AND bl.is_primary IS TRUE
          AND bl.effective_from <= now()
          AND (bl.effective_until IS NULL OR bl.effective_until > now())
      )
      AND public.operator_has_orm_maintenance_ready_aircraft(o.operator_id) IS TRUE
      AND EXISTS (
        SELECT 1
        FROM public.operator_sle_acceptances sa
        WHERE sa.operator_id = o.id
          AND sa.status = 'ACCEPTED'
          AND sa.agreement_version = (
            SELECT sv.version FROM public.operator_sle_versions sv
            WHERE sv.status = 'ACTIVE'
            ORDER BY sv.effective_at DESC LIMIT 1
          )
      )
  );
$function$;