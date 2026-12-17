import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import {
  hasPermission,
  sendError,
  sendSuccess,
  type AuthenticatedRequest,
} from '../auth.ts';
import { normalizeDocumentType, resolveDocumentRequirement } from '../services/documentRequirements.ts';
import {
  ALLOWED_DOCUMENT_MIMES,
  MAX_DOCUMENT_BYTES,
  processDocumentIntelligence,
  readPrivateFile,
  sanitizeFilename,
  toPublicIntelligenceSummary,
  validateFileMagicBytes,
  verifySignedViewQuery,
} from '../services/documentIntelligence.ts';
import {
  computeCrewCredentialState,
  computeMissionReusableDocuments,
  envelopeAircraft,
  envelopeDocument,
  envelopeMission,
} from '../stateEngine.ts';
import { createAuditEvent, store, syncDocumentExpirations } from '../store.ts';
import type {
  CrewDocument,
  DocumentScope,
  DocumentStatus,
  EvidenceStatus,
  OperatorDocument,
} from '../types.ts';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_DOCUMENT_BYTES },
});

export function handleOptionalSingleFileUpload(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.includes('multipart/form-data')) {
    next();
    return;
  }

  upload.single('file')(req, res, (err: unknown) => {
    const authReq = req as AuthenticatedRequest;
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        sendError(
          res,
          413,
          'FILE_TOO_LARGE',
          'Uploaded file exceeds the 20 MB maximum size limit.',
          authReq.requestId,
        );
        return;
      }
      sendError(res, 400, 'UPLOAD_ERROR', err.message, authReq.requestId);
      return;
    }
    if (err) {
      sendError(
        res,
        400,
        'UPLOAD_FAILED',
        'Could not process uploaded file.',
        authReq.requestId,
      );
      return;
    }
    next();
  });
}

export function handleRequiredSingleFileUpload(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.includes('multipart/form-data')) {
    const authReq = req as AuthenticatedRequest;
    sendError(
      res,
      400,
      'MULTIPART_REQUIRED',
      'Document uploads must use multipart/form-data with a file field.',
      authReq.requestId,
    );
    return;
  }
  handleOptionalSingleFileUpload(req, res, next);
}

function validateUploadedFile(
  req: AuthenticatedRequest,
  res: Response,
): Express.Multer.File | null {
  const file = req.file;
  if (!file || !file.buffer || file.buffer.length === 0) {
    sendError(
      res,
      400,
      'FILE_REQUIRED',
      'Please select a valid PDF or image file to upload.',
      req.requestId,
    );
    return null;
  }
  if (file.size > MAX_DOCUMENT_BYTES) {
    sendError(
      res,
      413,
      'FILE_TOO_LARGE',
      'Uploaded file exceeds the 20 MB maximum size limit.',
      req.requestId,
    );
    return null;
  }
  const mime = String(file.mimetype || '').toLowerCase();
  if (!ALLOWED_DOCUMENT_MIMES.has(mime)) {
    sendError(
      res,
      400,
      'UNSUPPORTED_FILE_TYPE',
      'Supported formats are PDF, JPEG, PNG, WEBP, HEIC, and HEIF.',
      req.requestId,
    );
    return null;
  }
  if (!validateFileMagicBytes(file.buffer, mime)) {
    sendError(
      res,
      400,
      'CORRUPT_OR_MISMATCHED_FILE',
      'File contents do not match the declared PDF or image format.',
      req.requestId,
    );
    return null;
  }
  return file;
}

function hashMultipartPayload(
  fileBuffer: Buffer,
  metadata: Record<string, unknown>,
): string {
  const fileHash = crypto.createHash('sha256').update(fileBuffer).digest('hex');
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ fileHash, ...metadata }))
    .digest('hex');
}

function checkMultipartIdempotency(
  scopeKey: string,
  req: AuthenticatedRequest,
  res: Response,
  fileBuffer: Buffer,
  metadata: Record<string, unknown>,
): { replayed: boolean; cacheKey: string | null; payloadHash: string; idempKey: string | null } {
  const idempKey = String(
    req.headers['idempotency-key'] || (req.body && req.body.idempotency_key) || '',
  ).trim();
  const payloadHash = hashMultipartPayload(fileBuffer, metadata);
  if (!idempKey) {
    return { replayed: false, cacheKey: null, payloadHash, idempKey: null };
  }
  const cacheKey = `${scopeKey}:${idempKey}`;
  const existing = store.idempotencyCache.get(cacheKey);
  if (existing) {
    if (existing.payloadHash !== payloadHash) {
      sendError(
        res,
        409,
        'IDEMPOTENCY_KEY_REUSED',
        'Idempotency-Key was reused with a different file or document details.',
        req.requestId,
      );
      return { replayed: true, cacheKey, payloadHash, idempKey };
    }
    res.status(existing.status).json(existing.body);
    return { replayed: true, cacheKey, payloadHash, idempKey };
  }
  return { replayed: false, cacheKey, payloadHash, idempKey };
}

function findRequirement(
  reqScope: 'operator' | 'pilot' | 'fleet' | 'mission',
  docType: string,
) {
  return resolveDocumentRequirement(store.documentRequirements, reqScope, docType);
}

function mapDocStatusToEvidenceStatus(status: DocumentStatus): EvidenceStatus {
  if (status === 'VALIDATION_PASSED') return 'VALIDATION_PASSED';
  if (status === 'UNDER_REVIEW') return 'UNDER_REVIEW';
  if (status === 'REVIEW_REQUIRED') return 'REVIEW_REQUIRED';
  if (status === 'PROCESSING_FAILED') return 'PROCESSING_FAILED';
  if (status === 'REJECTED' || status === 'EXPIRED') return 'REJECTED';
  return 'SUBMITTED';
}

export async function analyzeAndPersistDocument(params: {
  req: AuthenticatedRequest;
  res: Response;
  forcedScope?: DocumentScope;
  forcedStakeholderType?: 'operator' | 'pilot' | 'fleet' | 'mission';
  forcedStakeholderId?: string;
  forcedTargetDocId?: string;
  forcedWorkflow?: string;
}) {
  const { req, res } = params;
  const auth = req.auth!;

  const scopeInput = params.forcedScope || req.body?.scope;
  if (!scopeInput) {
    sendError(res, 400, 'DOCUMENT_SCOPE_REQUIRED', 'A document scope is required for every upload.', req.requestId);
    return;
  }
  const scopeRaw = String(scopeInput).trim().toLowerCase() as DocumentScope;

  if (scopeRaw === 'autofleet') {
    sendError(
      res,
      403,
      'AUTO_FLEET_WORKFLOW_RESTRICTED',
      'The autofleet scope is strictly restricted to autofleet workflows.',
      req.requestId,
    );
    return;
  }

  if (!['operator', 'fleet', 'mission'].includes(scopeRaw)) {
    sendError(
      res,
      400,
      'INVALID_DOCUMENT_SCOPE',
      'Supported OCC document scopes are operator, fleet, and mission.',
      req.requestId,
    );
    return;
  }

  const file = validateUploadedFile(req, res);
  if (!file) return;

  const stakeholderTypeRaw = String(
    params.forcedStakeholderType ||
      req.body?.stakeholder_type ||
      (scopeRaw === 'fleet' ? 'fleet' : scopeRaw === 'mission' ? 'mission' : 'operator'),
  )
    .trim()
    .toLowerCase();

  if (
    (scopeRaw === 'operator' && !['operator', 'pilot'].includes(stakeholderTypeRaw)) ||
    (scopeRaw === 'fleet' && stakeholderTypeRaw !== 'fleet') ||
    (scopeRaw === 'mission' && stakeholderTypeRaw !== 'mission')
  ) {
    sendError(
      res,
      400,
      'INVALID_STAKEHOLDER_TYPE',
      'Stakeholder type does not match the requested document scope.',
      req.requestId,
    );
    return;
  }

  const org = store.organisations.find((o) => o.id === auth.organisationId);
  if (!org) {
    sendError(res, 404, 'ORGANISATION_NOT_FOUND', 'Organisation record not found.', req.requestId);
    return;
  }

  const declaredDocType = normalizeDocumentType(
    req.body?.declared_doc_type ||
      req.body?.doc_type ||
      req.body?.document_type ||
      req.body?.evidence_type ||
      '',
  );
  if (!declaredDocType) {
    sendError(res, 400, 'DOCUMENT_TYPE_REQUIRED', 'Declare the exact document type required by this module.', req.requestId);
    return;
  }

  const submittedNumber = String(req.body?.document_number || req.body?.release_ref || '').trim();
  const submittedExpiresAt = String(req.body?.expires_at || req.body?.next_inspection_due || '').trim();
  const submittedAuthority = String(req.body?.issuing_authority || '').trim();
  const submittedTitle = String(req.body?.title || '').trim();
  const notes = String(req.body?.notes || '').trim();

  // Resolve and authorize entity ownership server-side (NEVER trust client operator_id!)
  let resolvedStakeholderId = auth.organisationId;
  let fleetRecord = null as (typeof store.aircraft)[number] | null;
  let crewRecord = null as (typeof store.personnel)[number] | null;
  let missionRecord = null as (typeof store.missions)[number] | null;
  let holderNameForComparison = org.legal_name;

  if (scopeRaw === 'operator' && stakeholderTypeRaw === 'pilot') {
    if (!hasPermission(auth, 'MANAGE_PERSONNEL') && !hasPermission(auth, 'SUBMIT_DOCUMENTS')) {
      sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot upload crew credentials.', req.requestId);
      return;
    }
    const targetCrewId = String(params.forcedStakeholderId || req.body?.stakeholder_id || req.body?.personnel_id || '').trim();
    crewRecord =
      store.personnel.find(
        (p) => p.id === targetCrewId && p.organisation_id === auth.organisationId,
      ) || null;
    if (!crewRecord) {
      sendError(
        res,
        404,
        'CREW_MEMBER_NOT_FOUND',
        'Crew member not found within your operator organisation.',
        req.requestId,
      );
      return;
    }
    resolvedStakeholderId = crewRecord.id;
    holderNameForComparison = crewRecord.full_name;
  } else if (scopeRaw === 'operator') {
    if (!hasPermission(auth, 'SUBMIT_DOCUMENTS')) {
      sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot upload company documents.', req.requestId);
      return;
    }
    resolvedStakeholderId = auth.organisationId;
    holderNameForComparison = org.legal_name;
  } else if (scopeRaw === 'fleet') {
    const isMaint = ['MAINTENANCE_RELEASE', 'AIRCRAFT_MEL', 'LATEST_MAINTENANCE_LOG', 'DEFERRED_DEFECT_REGISTER'].includes(declaredDocType);
    if (
      (isMaint && !hasPermission(auth, 'SUBMIT_MAINTENANCE') && !hasPermission(auth, 'MANAGE_FLEET')) ||
      (!isMaint && !hasPermission(auth, 'MANAGE_FLEET') && !hasPermission(auth, 'SUBMIT_DOCUMENTS'))
    ) {
      sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot upload fleet documents.', req.requestId);
      return;
    }
    const fleetIdentifier = String(
      params.forcedStakeholderId || req.body?.fleet_id || req.body?.aircraft_id || req.body?.stakeholder_id || '',
    ).trim();
    fleetRecord =
      store.aircraft.find(
        (a) =>
          a.organisation_id === auth.organisationId &&
          (a.id === fleetIdentifier || a.uuid === fleetIdentifier),
      ) || null;
    if (!fleetRecord) {
      sendError(
        res,
        404,
        'AIRCRAFT_NOT_FOUND',
        'Aircraft not found within your operator fleet.',
        req.requestId,
      );
      return;
    }
    const aircraftAuth = store.operatorAircraftAuthorizations.find(
      (au) =>
        au.operator_id === auth.organisationId &&
        au.aircraft_uuid === fleetRecord!.uuid &&
        au.status === 'ACTIVE',
    );
    if (!aircraftAuth) {
      sendError(
        res,
        403,
        'AIRCRAFT_AUTHORIZATION_REQUIRED',
        'An active operator-aircraft authorization is required to submit documents for this airframe.',
        req.requestId,
      );
      return;
    }
    resolvedStakeholderId = fleetRecord.uuid;
    holderNameForComparison = org.legal_name;
  } else if (scopeRaw === 'mission') {
    if (!hasPermission(auth, 'SUBMIT_MISSION_EVIDENCE')) {
      sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot submit mission documents.', req.requestId);
      return;
    }
    const missionIdentifier = String(
      params.forcedStakeholderId || req.body?.mission_id || req.body?.mission_reference || req.body?.stakeholder_id || '',
    ).trim();
    missionRecord =
      store.missions.find(
        (m) =>
          m.organisation_id === auth.organisationId &&
          (m.id === missionIdentifier || m.mission_reference === missionIdentifier),
      ) || null;
    if (!missionRecord) {
      sendError(
        res,
        404,
        'MISSION_NOT_FOUND',
        'Mission engagement not found within your operator account.',
        req.requestId,
      );
      return;
    }
    if (missionRecord.status !== 'ACCEPTED') {
      sendError(
        res,
        409,
        'ENGAGEMENT_NOT_ACTIVE',
        'Mission evidence can only be uploaded for accepted engagements.',
        req.requestId,
      );
      return;
    }
    resolvedStakeholderId = missionRecord.id;
  }

  const idemp = checkMultipartIdempotency(
    `docintel:${auth.organisationId}:${scopeRaw}:${stakeholderTypeRaw}:${resolvedStakeholderId}:${declaredDocType}`,
    req,
    res,
    file.buffer,
    {
      targetDocId: params.forcedTargetDocId || null,
      declaredDocType,
      submittedNumber,
      submittedExpiresAt,
    },
  );
  if (idemp.replayed) return;

  const reqScope =
    stakeholderTypeRaw === 'pilot'
      ? 'pilot'
      : scopeRaw === 'fleet'
      ? 'fleet'
      : scopeRaw === 'mission'
      ? 'mission'
      : 'operator';
  const requirement = findRequirement(reqScope, declaredDocType);
  if (!requirement) {
    sendError(
      res,
      422,
      'DOCUMENT_REQUIREMENT_NOT_CONFIGURED',
      `No unique active requirement is configured for ${reqScope} / ${declaredDocType}. The document has not been accepted or stored as compliant evidence.`,
      req.requestId,
    );
    return;
  }

  const workflowName =
    params.forcedWorkflow ||
    String(
      req.body?.workflow ||
        (params.forcedTargetDocId
          ? 'document_replacement'
          : stakeholderTypeRaw === 'pilot'
          ? 'pilot_credential_upload'
          : scopeRaw === 'fleet'
          ? declaredDocType === 'MAINTENANCE_RELEASE'
            ? 'aircraft_maintenance_release'
            : 'aircraft_document_upload'
          : scopeRaw === 'mission'
          ? 'mission_assurance_upload'
          : 'operator_onboarding_upload'),
    );

  const result = await processDocumentIntelligence({
    requestId: req.requestId || `req_${crypto.randomUUID().slice(0, 8)}`,
    idempotencyKey: idemp.idempKey,
    scope: scopeRaw as Exclude<DocumentScope, 'autofleet'>,
    stakeholderType: stakeholderTypeRaw as 'operator' | 'pilot' | 'fleet' | 'mission',
    stakeholderId: resolvedStakeholderId,
    operatorId: auth.organisationId,
    fleetId: fleetRecord?.uuid || null,
    missionId: missionRecord?.id || null,
    workflow: workflowName,
    declaredDocType,
    originalFilename: file.originalname,
    mimeType: file.mimetype,
    fileBuffer: file.buffer,
    submittedMetadata: {
      document_number: submittedNumber || undefined,
      expires_at: submittedExpiresAt || undefined,
      holder_name: holderNameForComparison,
      aircraft_registration: fleetRecord?.registration,
      issuing_authority: submittedAuthority || undefined,
      mission_reference: missionRecord?.mission_reference || undefined,
    },
    requirement,
    targetRecordId: params.forcedTargetDocId || null,
  });

  const now = new Date().toISOString();
  const safeFile = sanitizeFilename(file.originalname);
  const { event, validation, publicSummary } = result;

  // Persist into domain table strictly without independent auto-activation
  if (scopeRaw === 'operator' && stakeholderTypeRaw === 'pilot' && crewRecord) {
    let crewDoc = store.crewDocuments.find(
      (c) =>
        c.organisation_id === auth.organisationId &&
        c.stakeholder_id === crewRecord!.id &&
        c.document_type === declaredDocType &&
        c.status !== 'SUPERSEDED',
    );

    const resolvedExp = validation.resolvedExpiresAt;
    const resolvedNum = validation.resolvedDocumentNumber;
    const isRejectedOrFailed = ['REJECTED', 'EXPIRED', 'PROCESSING_FAILED', 'REVIEW_REQUIRED'].includes(
      validation.documentStatus,
    );

    if (crewDoc) {
      const prevStatus = crewDoc.status;
      for (const v of crewDoc.versions) {
        if (v.status !== 'SUPERSEDED') v.status = 'SUPERSEDED';
      }
      const nextVersion = crewDoc.current_version + 1;
      crewDoc.current_version = nextVersion;
      crewDoc.document_number = resolvedNum;
      crewDoc.issuing_authority = validation.resolvedIssuingAuthority;
      crewDoc.expires_at = resolvedExp;
      crewDoc.status = validation.documentStatus;
      crewDoc.authenticity_status = 'NOT_INDEPENDENTLY_VERIFIED';
      crewDoc.rejection_reason = isRejectedOrFailed ? validation.reasons.join(' ') : null;
      crewDoc.latest_event_id = event.event_id;
      crewDoc.latest_intelligence = publicSummary;
      crewDoc.updated_at = now;
      crewDoc.versions.push({
        version: nextVersion,
        file_reference: event.r2_storage_key,
        file_name: safeFile,
        mime_type: file.mimetype,
        file_size: file.size,
        submitted_at: now,
        submitted_by: auth.userId,
        status: validation.documentStatus,
        reviewer_decision_reason: validation.reasons.join(' '),
        reviewed_at: null,
        document_intelligence_event_id: event.event_id,
        validation_decision: validation.validationDecision,
        authenticity_status: 'NOT_INDEPENDENTLY_VERIFIED',
      });
      event.target_record_id = crewDoc.id;
      createAuditEvent({
        request_id: req.requestId!,
        correlation_id: `CDOC-${crewDoc.id}`,
        actor_id: auth.userId,
        actor_role: auth.role,
        organisation_id: auth.organisationId,
        resource_id: crewDoc.id,
        event_type: 'CREW_DOCUMENT_REPLACED',
        previous_state: prevStatus,
        resulting_state: validation.documentStatus,
        outcome: 'SUCCESS',
        failure_reason: null,
      });
    } else {
      const newId = `cdoc_${crypto.randomUUID().slice(0, 8)}`;
      crewDoc = {
        id: newId,
        organisation_id: auth.organisationId,
        scope: 'operator',
        stakeholder_type: 'pilot',
        stakeholder_id: crewRecord.id,
        document_type: declaredDocType as CrewDocument['document_type'],
        title: submittedTitle || `${declaredDocType.replace(/_/g, ' ')} — ${crewRecord.full_name}`,
        issuing_authority: validation.resolvedIssuingAuthority,
        document_number: resolvedNum,
        issued_at: result.event.structured_extraction?.issue_date || '',
        expires_at: resolvedExp,
        status: validation.documentStatus,
        authenticity_status: 'NOT_INDEPENDENTLY_VERIFIED',
        current_version: 1,
        rejection_reason: isRejectedOrFailed ? validation.reasons.join(' ') : null,
        latest_event_id: event.event_id,
        latest_intelligence: publicSummary,
        versions: [
          {
            version: 1,
            file_reference: event.r2_storage_key,
            file_name: safeFile,
            mime_type: file.mimetype,
            file_size: file.size,
            submitted_at: now,
            submitted_by: auth.userId,
            status: validation.documentStatus,
            reviewer_decision_reason: validation.reasons.join(' '),
            reviewed_at: null,
            document_intelligence_event_id: event.event_id,
            validation_decision: validation.validationDecision,
            authenticity_status: 'NOT_INDEPENDENTLY_VERIFIED',
          },
        ],
        updated_at: now,
      };
      store.crewDocuments.unshift(crewDoc);
      event.target_record_id = crewDoc.id;
      createAuditEvent({
        request_id: req.requestId!,
        correlation_id: `CDOC-${crewDoc.id}`,
        actor_id: auth.userId,
        actor_role: auth.role,
        organisation_id: auth.organisationId,
        resource_id: crewDoc.id,
        event_type: 'CREW_DOCUMENT_UPLOADED',
        previous_state: 'NONE',
        resulting_state: validation.documentStatus,
        outcome: 'SUCCESS',
        failure_reason: null,
      });
    }

    if (!crewRecord.documents.includes(safeFile)) {
      crewRecord.documents.unshift(safeFile);
    }
    crewRecord.updated_at = now;
    // IMPORTANT: Never auto-approve pilot (`crewRecord.status` stays SUBMITTED unless already VERIFIED and unaffected or updated by compliance team)
    if (crewRecord.status !== 'VERIFIED') {
      crewRecord.status = 'SUBMITTED';
    }

    syncDocumentExpirations(auth.organisationId);
    const crewReadiness = computeCrewCredentialState(crewRecord);

    const body = {
      success: true,
      data: {
        document: crewDoc,
        personnel: { ...crewRecord, ...crewReadiness },
        document_intelligence: publicSummary,
      },
      meta: { request_id: req.requestId!, timestamp: now },
    };
    storeIdempotencyResponse(idemp.cacheKey, idemp.payloadHash, 201, body);
    res.status(201).json(body);
    return;
  }

  if (scopeRaw === 'mission' && missionRecord) {
    const nextVersion =
      missionRecord.evidence.filter((e) => e.evidence_type === declaredDocType).length + 1;
    const evStatus = mapDocStatusToEvidenceStatus(validation.documentStatus);
    const evItem = {
      id: `ev_${crypto.randomUUID().slice(0, 8)}`,
      mission_reference: missionRecord.mission_reference,
      organisation_id: auth.organisationId,
      evidence_type: declaredDocType as (typeof missionRecord.evidence)[number]['evidence_type'],
      file_reference: event.r2_storage_key,
      file_name: safeFile,
      aircraft_id: missionRecord.assigned_aircraft_id,
      version: nextVersion,
      status: evStatus,
      reviewer_note: validation.reasons.join(' '),
      submitted_by: auth.userId,
      captured_at: now,
      notes: notes || validation.reasons[0] || '',
      document_intelligence_event_id: event.event_id,
      latest_intelligence: publicSummary,
    };
    missionRecord.evidence.unshift(evItem);
    missionRecord.updated_at = now;
    missionRecord.activity_log.unshift({
      id: `act_${crypto.randomUUID().slice(0, 6)}`,
      timestamp: now,
      event: `Mission document ${declaredDocType} v${nextVersion} scanned (${validation.validationDecision}); compliance confirmation remains required.`,
      actor: auth.fullName,
    });
    event.target_record_id = evItem.id;

    createAuditEvent({
      request_id: req.requestId!,
      correlation_id: `MSN-${missionRecord.id}`,
      actor_id: auth.userId,
      actor_role: auth.role,
      organisation_id: auth.organisationId,
      resource_id: evItem.id,
      event_type: 'MISSION_DOCUMENT_ANALYZED',
      previous_state: 'NOT_SUBMITTED',
      resulting_state: evStatus,
      outcome: 'SUCCESS',
      failure_reason: null,
    });

    const body = {
      success: true,
      data: {
        mission: envelopeMission(missionRecord, auth),
        evidence_item: evItem,
        document_intelligence: publicSummary,
      },
      meta: { request_id: req.requestId!, timestamp: now },
    };
    storeIdempotencyResponse(idemp.cacheKey, idemp.payloadHash, 201, body);
    res.status(201).json(body);
    return;
  }

  // Operator or Fleet document persistence (create new or replace existing)
  const resolvedExp = validation.resolvedExpiresAt;
  const resolvedNum = validation.resolvedDocumentNumber;
  const isFlagged = ['REJECTED', 'EXPIRED', 'PROCESSING_FAILED', 'REVIEW_REQUIRED'].includes(
    validation.documentStatus,
  );

  let targetDoc: OperatorDocument | undefined;
  if (params.forcedTargetDocId) {
    targetDoc = store.documents.find(
      (d) => d.id === params.forcedTargetDocId && d.organisation_id === auth.organisationId,
    );
    if (!targetDoc) {
      sendError(res, 404, 'DOCUMENT_NOT_FOUND', 'Document not found.', req.requestId);
      return;
    }
  } else {
    targetDoc = store.documents.find(
      (d) =>
        d.organisation_id === auth.organisationId &&
        d.scope === scopeRaw &&
        d.document_type === declaredDocType &&
        (scopeRaw === 'fleet' ? d.aircraft_id === fleetRecord!.id : !d.aircraft_id) &&
        d.status !== 'SUPERSEDED',
    );
  }

  let statusCode = 201;
  if (targetDoc) {
    statusCode = 200;
    const prevStatus = targetDoc.status;
    for (const v of targetDoc.versions) {
      if (v.status !== 'SUPERSEDED') v.status = 'SUPERSEDED';
    }
    const nextVersion = targetDoc.current_version + 1;
    targetDoc.current_version = nextVersion;
    targetDoc.document_number = resolvedNum;
    targetDoc.expires_at = resolvedExp;
    targetDoc.issuing_authority = validation.resolvedIssuingAuthority;
    targetDoc.status = validation.documentStatus;
    targetDoc.authenticity_status = 'NOT_INDEPENDENTLY_VERIFIED';
    targetDoc.rejection_reason = isFlagged ? validation.reasons.join(' ') : null;
    targetDoc.latest_event_id = event.event_id;
    targetDoc.latest_intelligence = publicSummary;
    targetDoc.updated_at = now;
    targetDoc.versions.push({
      version: nextVersion,
      file_reference: event.r2_storage_key,
      file_name: safeFile,
      mime_type: file.mimetype,
      file_size: file.size,
      submitted_at: now,
      submitted_by: auth.userId,
      status: validation.documentStatus,
      reviewer_decision_reason: validation.reasons.join(' '),
      reviewed_at: null,
      document_intelligence_event_id: event.event_id,
      validation_decision: validation.validationDecision,
      authenticity_status: 'NOT_INDEPENDENTLY_VERIFIED',
    });
    event.target_record_id = targetDoc.id;

    createAuditEvent({
      request_id: req.requestId!,
      correlation_id: `DOC-${targetDoc.id}`,
      actor_id: auth.userId,
      actor_role: auth.role,
      organisation_id: auth.organisationId,
      resource_id: targetDoc.id,
      event_type: 'DOCUMENT_VERSION_ANALYZED',
      previous_state: prevStatus,
      resulting_state: validation.documentStatus,
      outcome: 'SUCCESS',
      failure_reason: null,
    });
  } else {
    const docId = `doc_${crypto.randomUUID().slice(0, 8)}`;
    targetDoc = {
      id: docId,
      organisation_id: auth.organisationId,
      scope: scopeRaw === 'fleet' ? 'fleet' : 'operator',
      stakeholder_type: scopeRaw === 'fleet' ? 'fleet' : 'operator',
      stakeholder_id: resolvedStakeholderId,
      document_type: declaredDocType as OperatorDocument['document_type'],
      title:
        submittedTitle ||
        (fleetRecord
          ? `${declaredDocType.replace(/_/g, ' ')} — ${fleetRecord.registration}`
          : declaredDocType.replace(/_/g, ' ')),
      issuing_authority: validation.resolvedIssuingAuthority,
      issuer_country: result.event.structured_extraction?.issuer_country || '',
      document_number: resolvedNum,
      issued_at: result.event.structured_extraction?.issue_date || '',
      expires_at: resolvedExp,
      aircraft_id: fleetRecord?.id || null,
      aircraft_uuid: fleetRecord?.uuid || null,
      status: validation.documentStatus,
      authenticity_status: 'NOT_INDEPENDENTLY_VERIFIED',
      current_version: 1,
      rejection_reason: isFlagged ? validation.reasons.join(' ') : null,
      latest_event_id: event.event_id,
      latest_intelligence: publicSummary,
      versions: [
        {
          version: 1,
          file_reference: event.r2_storage_key,
          file_name: safeFile,
          mime_type: file.mimetype,
          file_size: file.size,
          submitted_at: now,
          submitted_by: auth.userId,
          status: validation.documentStatus,
          reviewer_decision_reason: validation.reasons.join(' '),
          reviewed_at: null,
          document_intelligence_event_id: event.event_id,
          validation_decision: validation.validationDecision,
          authenticity_status: 'NOT_INDEPENDENTLY_VERIFIED',
        },
      ],
      updated_at: now,
    };
    store.documents.unshift(targetDoc);
    event.target_record_id = targetDoc.id;

    createAuditEvent({
      request_id: req.requestId!,
      correlation_id: `DOC-${targetDoc.id}`,
      actor_id: auth.userId,
      actor_role: auth.role,
      organisation_id: auth.organisationId,
      resource_id: targetDoc.id,
      event_type: 'DOCUMENT_UPLOADED_AND_ANALYZED',
      previous_state: 'PENDING',
      resulting_state: validation.documentStatus,
      outcome: 'SUCCESS',
      failure_reason: null,
    });
  }

  // If fleet scope, attach filename reference and handle maintenance status WITHOUT auto-releasing!
  if (fleetRecord) {
    if (!fleetRecord.documents.includes(safeFile)) {
      fleetRecord.documents.unshift(safeFile);
    }
    if (declaredDocType === 'MAINTENANCE_RELEASE') {
      fleetRecord.maintenance_release_ref = validation.resolvedDocumentNumber;
      fleetRecord.next_inspection_due = validation.resolvedExpiresAt;
      // CRITICAL: Document Intelligence NEVER sets MAINTENANCE_READY!
      fleetRecord.maintenance_status = 'PENDING_RELEASE';
      fleetRecord.reported_defects =
        notes || 'Maintenance release certificate uploaded and awaiting compliance clearance.';
    }
    fleetRecord.updated_at = now;
  }

  syncDocumentExpirations(auth.organisationId);

  const body = {
    success: true,
    data: {
      ...envelopeDocument(targetDoc, auth),
      document_intelligence: publicSummary,
      aircraft: fleetRecord ? envelopeAircraft(fleetRecord, auth) : undefined,
    },
    meta: { request_id: req.requestId!, timestamp: now },
  };
  storeIdempotencyResponse(idemp.cacheKey, idemp.payloadHash, statusCode, body);
  res.status(statusCode).json(body);
}

function storeIdempotencyResponse(
  cacheKey: string | null,
  payloadHash: string,
  status: number,
  body: unknown,
) {
  if (cacheKey) {
    store.idempotencyCache.set(cacheKey, { payloadHash, status, body });
  }
}

export async function analyzeCentralEndpointHandler(
  req: AuthenticatedRequest,
  res: Response,
) {
  await analyzeAndPersistDocument({ req, res });
}

export async function operatorUploadEndpointHandler(
  req: AuthenticatedRequest,
  res: Response,
) {
  await analyzeAndPersistDocument({
    req,
    res,
    forcedScope: 'operator',
    forcedStakeholderType: 'operator',
    forcedWorkflow: 'operator_onboarding_upload',
  });
}

export async function replaceDocumentMultipartOrJsonHandler(
  req: AuthenticatedRequest,
  res: Response,
) {
  const auth = req.auth!;
  if (!hasPermission(auth, 'SUBMIT_DOCUMENTS')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot replace documents.', req.requestId);
    return;
  }

  const doc = store.documents.find(
    (d) => d.id === req.params.id && d.organisation_id === auth.organisationId,
  );
  if (!doc) {
    sendError(res, 404, 'DOCUMENT_NOT_FOUND', 'Document not found.', req.requestId);
    return;
  }

  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (contentType.includes('multipart/form-data')) {
    req.body = {
      ...req.body,
      declared_doc_type: doc.document_type,
    };
    await analyzeAndPersistDocument({
      req,
      res,
      forcedScope: doc.scope,
      forcedStakeholderType: doc.stakeholder_type,
      forcedStakeholderId: doc.aircraft_uuid || doc.aircraft_id || auth.organisationId,
      forcedTargetDocId: doc.id,
      forcedWorkflow: 'document_replacement',
    });
    return;
  }

  // Backward-compatible JSON replacement path (never self-verifies)
  const prevStatus = doc.status;
  for (const v of doc.versions) {
    if (v.status !== 'SUPERSEDED') v.status = 'SUPERSEDED';
  }
  const nextVersion = doc.current_version + 1;
  const now = new Date().toISOString();
  const fileName = sanitizeFilename(String(req.body?.file_name || `${doc.document_type}_v${nextVersion}.pdf`));

  if (req.body?.document_number) doc.document_number = String(req.body.document_number);
  if (req.body?.expires_at) doc.expires_at = String(req.body.expires_at);
  doc.current_version = nextVersion;
  doc.status = 'UNDER_REVIEW';
  doc.authenticity_status = 'NOT_INDEPENDENTLY_VERIFIED';
  doc.rejection_reason = null;
  doc.updated_at = now;
  doc.versions.push({
    version: nextVersion,
    file_reference: `${doc.scope}/${doc.stakeholder_id}/${doc.id}_v${nextVersion}-${fileName}`,
    file_name: fileName,
    submitted_at: now,
    submitted_by: auth.userId,
    status: 'UNDER_REVIEW',
    reviewer_decision_reason: null,
    reviewed_at: null,
    authenticity_status: 'NOT_INDEPENDENTLY_VERIFIED',
  });

  syncDocumentExpirations(auth.organisationId);

  createAuditEvent({
    request_id: req.requestId!,
    correlation_id: `DOC-${doc.id}`,
    actor_id: auth.userId,
    actor_role: auth.role,
    organisation_id: auth.organisationId,
    resource_id: doc.id,
    event_type: 'DOCUMENT_VERSION_REPLACED',
    previous_state: prevStatus,
    resulting_state: 'UNDER_REVIEW',
    outcome: 'SUCCESS',
    failure_reason: null,
  });

  sendSuccess(res, 200, envelopeDocument(doc, auth), req.requestId);
}

export async function crewDocumentUploadHandler(
  req: AuthenticatedRequest,
  res: Response,
) {
  await analyzeAndPersistDocument({
    req,
    res,
    forcedScope: 'operator',
    forcedStakeholderType: 'pilot',
    forcedStakeholderId: String(req.params.id),
    forcedWorkflow: 'pilot_credential_upload',
  });
}

export async function aircraftDocumentUploadHandler(
  req: AuthenticatedRequest,
  res: Response,
) {
  await analyzeAndPersistDocument({
    req,
    res,
    forcedScope: 'fleet',
    forcedStakeholderType: 'fleet',
    forcedStakeholderId: String(req.params.id),
    forcedWorkflow: 'aircraft_document_upload',
  });
}

export async function maintenanceRecordHandler(
  req: AuthenticatedRequest,
  res: Response,
) {
  const auth = req.auth!;
  if (!hasPermission(auth, 'SUBMIT_MAINTENANCE')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot submit maintenance records.', req.requestId);
    return;
  }

  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (contentType.includes('multipart/form-data') && req.file) {
    const requestedType = normalizeDocumentType(
      req.body?.declared_doc_type || req.body?.doc_type || 'MAINTENANCE_RELEASE',
    );
    const allowedMaintenanceTypes = new Set([
      'MAINTENANCE_RELEASE',
      'AIRCRAFT_MEL',
      'LATEST_MAINTENANCE_LOG',
      'DEFERRED_DEFECT_REGISTER',
    ]);
    if (!allowedMaintenanceTypes.has(requestedType)) {
      sendError(res, 400, 'UNSUPPORTED_MAINTENANCE_DOCUMENT_TYPE', 'Choose a maintenance release, approved aircraft MEL, latest maintenance log, or deferred defect register.', req.requestId);
      return;
    }
    req.body = {
      ...req.body,
      declared_doc_type: requestedType,
    };
    await analyzeAndPersistDocument({
      req,
      res,
      forcedScope: 'fleet',
      forcedStakeholderType: 'fleet',
      forcedStakeholderId: String(req.params.id),
      forcedWorkflow: requestedType === 'MAINTENANCE_RELEASE'
        ? 'aircraft_maintenance_release'
        : `aircraft_${requestedType.toLowerCase()}_upload`,
    });
    return;
  }

  const ac = store.aircraft.find(
    (a) => a.id === req.params.id && a.organisation_id === auth.organisationId,
  );
  if (!ac) {
    sendError(res, 404, 'AIRCRAFT_NOT_FOUND', 'Aircraft not found.', req.requestId);
    return;
  }
  ac.maintenance_release_ref = String(req.body?.release_ref || `CRS-${ac.registration}-${Date.now()}`);
  ac.next_inspection_due = String(req.body?.next_inspection_due || ac.next_inspection_due);
  ac.maintenance_status = 'PENDING_RELEASE';
  ac.reported_defects = String(req.body?.notes || 'Maintenance release evidence submitted for verification.');
  ac.updated_at = new Date().toISOString();
  sendSuccess(res, 200, envelopeAircraft(ac, auth), req.requestId);
}

export async function missionEvidenceHandler(
  req: AuthenticatedRequest,
  res: Response,
) {
  const auth = req.auth!;
  if (!hasPermission(auth, 'SUBMIT_MISSION_EVIDENCE')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot submit assurance evidence.', req.requestId);
    return;
  }

  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (contentType.includes('multipart/form-data')) {
    req.body = {
      ...req.body,
      declared_doc_type: String(req.body?.evidence_type || req.body?.declared_doc_type || 'OVERFLIGHT_PERMIT'),
    };
    await analyzeAndPersistDocument({
      req,
      res,
      forcedScope: 'mission',
      forcedStakeholderType: 'mission',
      forcedStakeholderId: String(req.params.mission_reference),
      forcedWorkflow: 'mission_assurance_upload',
    });
    return;
  }

  const msn = store.missions.find(
    (m) =>
      (m.mission_reference === req.params.mission_reference || m.id === req.params.mission_reference) &&
      m.organisation_id === auth.organisationId,
  );
  if (!msn || msn.status !== 'ACCEPTED') {
    sendError(res, 409, 'ENGAGEMENT_NOT_ACTIVE', 'Evidence requires an accepted engagement.', req.requestId);
    return;
  }
  const now = new Date().toISOString();
  const evidenceType = req.body?.evidence_type || 'AIRCRAFT_READY';
  const fileName = sanitizeFilename(String(req.body?.file_name || `${msn.mission_reference}_${evidenceType}.pdf`));
  const item = {
    id: `ev_${crypto.randomUUID().slice(0, 6)}`,
    mission_reference: msn.mission_reference,
    organisation_id: auth.organisationId,
    evidence_type: evidenceType,
    file_reference: `mission/${msn.id}/${fileName}`,
    file_name: fileName,
    aircraft_id: msn.assigned_aircraft_id,
    version: msn.evidence.filter((e) => e.evidence_type === evidenceType).length + 1,
    status: 'SUBMITTED' as const,
    reviewer_note: null,
    submitted_by: auth.userId,
    captured_at: now,
    notes: String(req.body?.notes || ''),
  };
  msn.evidence.unshift(item);
  msn.updated_at = now;
  msn.activity_log.unshift({
    id: `act_${crypto.randomUUID().slice(0, 6)}`,
    timestamp: now,
    event: `Assurance evidence ${evidenceType} v${item.version} submitted (subject to compliance verification).`,
    actor: auth.fullName,
  });
  sendSuccess(res, 201, envelopeMission(msn, auth), req.requestId);
}

export function getMissionComplianceHandler(req: AuthenticatedRequest, res: Response) {
  const auth = req.auth!;
  const msn = store.missions.find(
    (m) =>
      (m.mission_reference === req.params.mission_reference || m.id === req.params.mission_reference) &&
      m.organisation_id === auth.organisationId,
  );
  if (!msn) {
    sendError(res, 404, 'MISSION_NOT_FOUND', 'Mission not found.', req.requestId);
    return;
  }

  const reusable = computeMissionReusableDocuments(msn);
  const missionRequirements = store.documentRequirements.filter(
    (r) => r.active && r.scope === 'mission',
  );

  const checklist = missionRequirements.map((reqItem) => {
    const uploaded = msn.evidence.find((e) => e.evidence_type === reqItem.doc_type);
    return {
      requirement: reqItem,
      satisfied: uploaded?.status === 'ACCEPTED',
      status: uploaded?.status || 'NOT_SUBMITTED',
      evidence_item: uploaded || null,
    };
  });

  sendSuccess(
    res,
    200,
    {
      mission_reference: msn.mission_reference,
      reusable_documents: reusable,
      mission_checklist: checklist,
    },
    req.requestId,
  );
}

export function getDocumentExpirationsHandler(req: AuthenticatedRequest, res: Response) {
  const auth = req.auth!;
  const records = syncDocumentExpirations(auth.organisationId);
  sendSuccess(
    res,
    200,
    {
      summary: {
        expired: records.filter((r) => r.alert_tier === 'EXPIRED').length,
        within_24h: records.filter((r) => r.alert_tier === 'WITHIN_24H').length,
        within_7d: records.filter((r) => r.alert_tier === 'WITHIN_7D').length,
        within_30d: records.filter((r) => r.alert_tier === 'WITHIN_30D').length,
        valid: records.filter((r) => r.alert_tier === 'VALID').length,
      },
      expirations: records,
    },
    req.requestId,
  );
}

export function getDocumentEventsHandler(req: AuthenticatedRequest, res: Response) {
  const auth = req.auth!;
  const docId = String(req.params.id);
  const events = store.documentIntelligenceEvents
    .filter(
      (e) =>
        e.operator_id === auth.organisationId &&
        (e.target_record_id === docId || e.event_id === docId),
    )
    .map((e) => toPublicIntelligenceSummary(e));
  sendSuccess(res, 200, { events }, req.requestId);
}

export async function serveSignedPrivateFileHandler(
  req: AuthenticatedRequest,
  res: Response,
) {
  const auth = req.auth!;
  const key = String(req.query.key || '');
  const expires = String(req.query.expires || '');
  const sig = String(req.query.sig || '');

  if (!key) {
    sendError(
      res,
      403,
      'INVALID_OR_EXPIRED_DOCUMENT_LINK',
      'Private document access link is invalid or has expired.',
      req.requestId,
    );
    return;
  }

  if (!auth.isPlatformAdmin && !verifySignedViewQuery(key, auth.organisationId, expires, sig)) {
    sendError(
      res,
      403,
      'INVALID_OR_EXPIRED_DOCUMENT_LINK',
      'Private document access link is invalid or has expired.',
      req.requestId,
    );
    return;
  }

  const evt = store.documentIntelligenceEvents.find((e) =>
    auth.isPlatformAdmin
      ? e.r2_storage_key === key
      : e.r2_storage_key === key && e.operator_id === auth.organisationId,
  );
  if (!evt) {
    sendError(res, 404, 'DOCUMENT_FILE_NOT_FOUND', 'Document file not found.', req.requestId);
    return;
  }

  if (auth.isPlatformAdmin && !verifySignedViewQuery(key, evt.operator_id, expires, sig)) {
    sendError(
      res,
      403,
      'INVALID_OR_EXPIRED_DOCUMENT_LINK',
      'Private document access link is invalid or has expired.',
      req.requestId,
    );
    return;
  }

  const buffer = await readPrivateFile(key);
  if (!buffer) {
    sendError(res, 404, 'DOCUMENT_FILE_MISSING', 'Document binary is unavailable.', req.requestId);
    return;
  }

  res.setHeader('Content-Type', evt.mime_type || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="${evt.original_filename}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.status(200).send(buffer);
}
