insert into public.orm_document_requirements
  (scope, doc_type, mandatory, expiry_required, minimum_validation_score, active, description)
select 'AIRCRAFT', 'AIRCRAFT_MEL', true, false, 74, true,
  'Current approved aircraft-specific Minimum Equipment List, including revision and applicability.'
where not exists (
  select 1 from public.orm_document_requirements where scope='AIRCRAFT' and doc_type='AIRCRAFT_MEL' and active=true
);
insert into public.orm_document_requirements
  (scope, doc_type, mandatory, expiry_required, minimum_validation_score, active, description)
select 'AIRCRAFT', 'LATEST_MAINTENANCE_LOG', true, false, 70, true,
  'Most recent available maintenance log issued by the operator maintenance department.'
where not exists (
  select 1 from public.orm_document_requirements where scope='AIRCRAFT' and doc_type='LATEST_MAINTENANCE_LOG' and active=true
);
insert into public.orm_document_requirements
  (scope, doc_type, mandatory, expiry_required, minimum_validation_score, active, description)
select 'AIRCRAFT', 'DEFERRED_DEFECT_REGISTER', false, false, 70, true,
  'Separate deferred-defect register where maintained independently of the MEL and maintenance log.'
where not exists (
  select 1 from public.orm_document_requirements where scope='AIRCRAFT' and doc_type='DEFERRED_DEFECT_REGISTER' and active=true
);
