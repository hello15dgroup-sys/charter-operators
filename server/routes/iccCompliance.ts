import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.ts';
import { sendError, sendSuccess } from '../auth.ts';
import { requireIccPermission } from '../iccAuth.ts';
import { createAuditEvent, store, syncDocumentExpirations } from '../store.ts';
import { readPrivateFile, toPublicIntelligenceSummary } from '../services/documentIntelligence.ts';

export const iccComplianceRouter = Router();

const isManualReviewStatus = (status: string) =>
  status === 'UNDER_REVIEW' || status === 'REVIEW_REQUIRED';

iccComplianceRouter.get(
  '/manual-review-queue',
  requireIccPermission('DOCUMENT_REVIEW'),
  (req: AuthenticatedRequest, res: Response) => {
    const documents = store.documents
      .filter((doc) => doc.status !== 'SUPERSEDED' && isManualReviewStatus(doc.status))
      .map((doc) => ({
        resource_type: 'operator_document' as const,
        resource_id: doc.id,
        organisation_id: doc.organisation_id,
        title: doc.title,
        document_type: doc.document_type,
        scope: doc.scope,
        status: doc.status,
        submitted_at: doc.versions[doc.versions.length - 1]?.submitted_at || doc.updated_at,
        submitted_by: doc.versions[doc.versions.length - 1]?.submitted_by || null,
        latest_intelligence: doc.latest_intelligence || null,
        latest_version: doc.versions[doc.versions.length - 1] || null,
        version_history: doc.versions.map((version) => ({ version: version.version, file_name: version.file_name, status: version.status, submitted_at: version.submitted_at, reviewed_at: version.reviewed_at, validation_decision: version.validation_decision, authenticity_status: version.authenticity_status, reviewer_decision_reason: version.reviewer_decision_reason })),
      }));

    const crewDocuments = store.crewDocuments
      .filter((doc) => doc.status !== 'SUPERSEDED' && isManualReviewStatus(doc.status))
      .map((doc) => ({
        resource_type: 'crew_document' as const,
        resource_id: doc.id,
        organisation_id: doc.organisation_id,
        stakeholder_id: doc.stakeholder_id,
        title: doc.title,
        document_type: doc.document_type,
        scope: doc.scope,
        status: doc.status,
        submitted_at: doc.versions[doc.versions.length - 1]?.submitted_at || doc.updated_at,
        submitted_by: doc.versions[doc.versions.length - 1]?.submitted_by || null,
        latest_intelligence: doc.latest_intelligence || null,
        latest_version: doc.versions[doc.versions.length - 1] || null,
        version_history: doc.versions.map((version) => ({ version: version.version, file_name: version.file_name, status: version.status, submitted_at: version.submitted_at, reviewed_at: version.reviewed_at, validation_decision: version.validation_decision, authenticity_status: version.authenticity_status, reviewer_decision_reason: version.reviewer_decision_reason })),
      }));

    const missionEvidence = store.missions.flatMap((mission) =>
      mission.evidence
        .filter((item) => isManualReviewStatus(item.status))
        .map((item) => {
          const intelligenceEvent = store.documentIntelligenceEvents.find(
            (event) => event.event_id === item.document_intelligence_event_id,
          );
          return {
            resource_type: 'mission_evidence' as const,
            resource_id: item.id,
            organisation_id: mission.organisation_id,
            mission_id: mission.id,
            mission_reference: mission.mission_reference,
            title: item.evidence_type.replace(/_/g, ' '),
            document_type: item.evidence_type,
            scope: 'mission' as const,
            status: item.status,
            submitted_at: item.captured_at,
            submitted_by: item.submitted_by,
            latest_intelligence: item.latest_intelligence ||
              (intelligenceEvent ? toPublicIntelligenceSummary(intelligenceEvent) : null),
            latest_version: {
              file_reference: item.file_reference,
              file_name: item.file_name,
              submitted_at: item.captured_at,
              submitted_by: item.submitted_by,
              status: item.status,
              reviewer_decision_reason: item.reviewer_note,
            },
          };
        }),
    );

    const queue = [...documents, ...crewDocuments, ...missionEvidence].sort((a, b) =>
      a.submitted_at.localeCompare(b.submitted_at),
    );

    sendSuccess(res, 200, {
      queue,
      count: queue.length,
      reviewer: {
        user_id: req.iccStaff?.userId || req.auth?.userId || null,
        role: req.iccStaff?.role || null,
      },
    }, req.requestId);
  },
);

iccComplianceRouter.get(
  '/manual-review/:resourceType/:resourceId/file',
  requireIccPermission('DOCUMENT_REVIEW'),
  async (req: AuthenticatedRequest, res: Response) => {
    const resourceType = String(req.params.resourceType || '');
    const resourceId = String(req.params.resourceId || '').trim();
    const reviewer = req.iccStaff;
    if (!reviewer) {
      sendError(res, 403, 'ICC_STAFF_ACCESS_REQUIRED', 'Authenticated ICC reviewer context is required.', req.requestId);
      return;
    }

    let storageKey = '';
    let fileName = 'compliance-evidence';
    let mimeType = 'application/octet-stream';
    let organisationId: string | null = null;
    let version = 1;

    if (resourceType === 'operator_document') {
      const doc = store.documents.find((item) => item.id === resourceId);
      const latest = doc?.versions[doc.versions.length - 1];
      if (!doc || !latest) {
        sendError(res, 404, 'MANUAL_REVIEW_FILE_NOT_FOUND', 'The requested operator evidence file was not found.', req.requestId);
        return;
      }
      storageKey = latest.file_reference;
      fileName = latest.file_name;
      mimeType = latest.mime_type || mimeType;
      organisationId = doc.organisation_id;
      version = latest.version;
    } else if (resourceType === 'crew_document') {
      const doc = store.crewDocuments.find((item) => item.id === resourceId);
      const latest = doc?.versions[doc.versions.length - 1];
      if (!doc || !latest) {
        sendError(res, 404, 'MANUAL_REVIEW_FILE_NOT_FOUND', 'The requested crew evidence file was not found.', req.requestId);
        return;
      }
      storageKey = latest.file_reference;
      fileName = latest.file_name;
      mimeType = latest.mime_type || mimeType;
      organisationId = doc.organisation_id;
      version = latest.version;
    } else if (resourceType === 'mission_evidence') {
      const mission = store.missions.find((item) => item.evidence.some((evidence) => evidence.id === resourceId));
      const evidence = mission?.evidence.find((item) => item.id === resourceId);
      if (!mission || !evidence) {
        sendError(res, 404, 'MANUAL_REVIEW_FILE_NOT_FOUND', 'The requested mission evidence file was not found.', req.requestId);
        return;
      }
      storageKey = evidence.file_reference;
      fileName = evidence.file_name;
      organisationId = mission.organisation_id || null;
    } else {
      sendError(res, 400, 'MANUAL_REVIEW_RESOURCE_INVALID', 'Unsupported compliance evidence resource type.', req.requestId);
      return;
    }

    if (!storageKey || !organisationId) {
      sendError(res, 404, 'MANUAL_REVIEW_FILE_NOT_FOUND', 'The requested evidence file is unavailable.', req.requestId);
      return;
    }

    const bytes = await readPrivateFile(storageKey);
    if (!bytes) {
      sendError(res, 503, 'PRIVATE_EVIDENCE_UNAVAILABLE', 'The original evidence is not available from private storage. No substitute file was provided.', req.requestId);
      return;
    }

    createAuditEvent({
      request_id: req.requestId!,
      correlation_id: `ICC-EVIDENCE-VIEW-${resourceType}-${resourceId}-V${version}`,
      actor_id: reviewer.userId,
      actor_role: reviewer.role,
      organisation_id: organisationId,
      resource_id: resourceId,
      event_type: 'ICC_MANUAL_EVIDENCE_FILE_VIEWED',
      previous_state: 'UNMODIFIED',
      resulting_state: 'UNMODIFIED',
      outcome: 'SUCCESS',
      failure_reason: null,
    });

    res.status(200);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Length', String(bytes.length));
    res.setHeader('Content-Disposition', `inline; filename="${fileName.replace(/["\\\\\r\n]/g, '_')}"`);
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(bytes);
  },
);

iccComplianceRouter.post(
  '/manual-review/:resourceType/:resourceId/decision',
  requireIccPermission('DOCUMENT_REVIEW'),
  (req: AuthenticatedRequest, res: Response) => {
    const resourceType = String(req.params.resourceType || '');
    const resourceId = String(req.params.resourceId || '').trim();
    const decision = String(req.body?.decision || '').trim().toUpperCase();
    const note = String(req.body?.note || '').trim();

    if (!['operator_document', 'crew_document', 'mission_evidence'].includes(resourceType)) {
      sendError(res, 400, 'MANUAL_REVIEW_RESOURCE_INVALID', 'Unsupported compliance evidence resource type.', req.requestId);
      return;
    }
    if (!resourceId || !['APPROVE', 'REJECT'].includes(decision) || note.length < 8) {
      sendError(res, 400, 'MANUAL_REVIEW_DECISION_INVALID', 'A valid resource, APPROVE or REJECT decision, and reviewer note of at least 8 characters are required.', req.requestId);
      return;
    }

    const now = new Date().toISOString();
    const reviewer = req.iccStaff;
    if (!reviewer) {
      sendError(res, 403, 'ICC_STAFF_ACCESS_REQUIRED', 'Authenticated ICC reviewer context is required.', req.requestId);
      return;
    }

    if (resourceType === 'operator_document') {
      const doc = store.documents.find((item) => item.id === resourceId);
      if (!doc) {
        sendError(res, 404, 'MANUAL_REVIEW_DOCUMENT_NOT_FOUND', 'Operator document was not found.', req.requestId);
        return;
      }
      if (!isManualReviewStatus(doc.status)) {
        sendError(res, 409, 'MANUAL_REVIEW_ALREADY_DECIDED', 'This document is no longer awaiting manual review.', req.requestId);
        return;
      }

      const previous = doc.status;
      const approved = decision === 'APPROVE';
      doc.status = approved ? 'ACCEPTED' : 'REQUIRES_RESUBMISSION';
      doc.authenticity_status = approved ? 'MANUALLY_REVIEWED' : 'NOT_INDEPENDENTLY_VERIFIED';
      doc.rejection_reason = approved ? null : note;
      doc.updated_at = now;
      const latest = doc.versions[doc.versions.length - 1];
      if (latest) {
        latest.status = doc.status;
        latest.authenticity_status = doc.authenticity_status;
        latest.reviewed_at = now;
        latest.reviewer_decision_reason = note;
      }
      if (doc.latest_intelligence) {
        doc.latest_intelligence.authenticity_status = doc.authenticity_status;
      }

      syncDocumentExpirations(doc.organisation_id);
      createAuditEvent({
        request_id: req.requestId!,
        correlation_id: `ICC-MANUAL-DOC-${doc.id}-V${doc.current_version}`,
        actor_id: reviewer.userId,
        actor_role: reviewer.role,
        organisation_id: doc.organisation_id,
        resource_id: doc.id,
        event_type: approved ? 'ICC_MANUAL_DOCUMENT_APPROVED' : 'ICC_MANUAL_DOCUMENT_REJECTED',
        previous_state: previous,
        resulting_state: doc.status,
        outcome: 'SUCCESS',
        failure_reason: null,
      });
      sendSuccess(res, 200, {
        resource_type: resourceType,
        resource_id: doc.id,
        status: doc.status,
        reviewer_note: note,
        reviewed_at: now,
      }, req.requestId);
      return;
    }

    if (resourceType === 'mission_evidence') {
      const mission = store.missions.find((item) =>
        item.organisation_id && item.evidence.some((evidence) => evidence.id === resourceId),
      );
      const evidence = mission?.evidence.find((item) => item.id === resourceId);
      if (!mission || !evidence) {
        sendError(res, 404, 'MANUAL_REVIEW_MISSION_EVIDENCE_NOT_FOUND', 'Mission evidence was not found.', req.requestId);
        return;
      }
      if (!isManualReviewStatus(evidence.status)) {
        sendError(res, 409, 'MANUAL_REVIEW_ALREADY_DECIDED', 'This mission evidence is no longer awaiting manual review.', req.requestId);
        return;
      }
      const previous = evidence.status;
      const approved = decision === 'APPROVE';
      evidence.status = approved ? 'ACCEPTED' : 'REJECTED';
      evidence.reviewer_note = note;
      if (evidence.latest_intelligence && approved) {
        evidence.latest_intelligence.authenticity_status = 'MANUALLY_REVIEWED';
      }
      mission.activity_log.unshift({
        id: `act_${crypto.randomUUID().slice(0, 6)}`,
        timestamp: now,
        event: `ICC manually ${approved ? 'approved' : 'rejected'} mission evidence ${evidence.evidence_type}.`,
        actor: reviewer.fullName,
      });
      mission.updated_at = now;
      createAuditEvent({
        request_id: req.requestId!,
        correlation_id: `ICC-MANUAL-MISSION-EVIDENCE-${evidence.id}`,
        actor_id: reviewer.userId,
        actor_role: reviewer.role,
        organisation_id: mission.organisation_id,
        resource_id: evidence.id,
        event_type: approved ? 'ICC_MANUAL_MISSION_EVIDENCE_APPROVED' : 'ICC_MANUAL_MISSION_EVIDENCE_REJECTED',
        previous_state: previous,
        resulting_state: evidence.status,
        outcome: 'SUCCESS',
        failure_reason: null,
      });
      sendSuccess(res, 200, {
        resource_type: resourceType,
        resource_id: evidence.id,
        status: evidence.status,
        reviewer_note: note,
        reviewed_at: now,
      }, req.requestId);
      return;
    }

    const doc = store.crewDocuments.find((item) => item.id === resourceId);
    if (!doc) {
      sendError(res, 404, 'MANUAL_REVIEW_CREW_DOCUMENT_NOT_FOUND', 'Crew document was not found.', req.requestId);
      return;
    }
    if (!isManualReviewStatus(doc.status)) {
      sendError(res, 409, 'MANUAL_REVIEW_ALREADY_DECIDED', 'This crew document is no longer awaiting manual review.', req.requestId);
      return;
    }

    const previous = doc.status;
    const approved = decision === 'APPROVE';
    doc.status = approved ? 'ACCEPTED' : 'REQUIRES_RESUBMISSION';
    doc.authenticity_status = approved ? 'MANUALLY_REVIEWED' : 'NOT_INDEPENDENTLY_VERIFIED';
    doc.rejection_reason = approved ? null : note;
    doc.updated_at = now;
    const latest = doc.versions[doc.versions.length - 1];
    if (latest) {
      latest.status = doc.status;
      latest.authenticity_status = doc.authenticity_status;
      latest.reviewed_at = now;
      latest.reviewer_decision_reason = note;
    }
    if (doc.latest_intelligence) {
      doc.latest_intelligence.authenticity_status = doc.authenticity_status;
    }

    const crewMember = store.personnel.find(
      (person) => person.id === doc.stakeholder_id && person.organisation_id === doc.organisation_id,
    );
    if (crewMember) {
      crewMember.status = approved ? 'VERIFIED' : 'SUBMITTED';
      crewMember.updated_at = now;
    }

    syncDocumentExpirations(doc.organisation_id);
    createAuditEvent({
      request_id: req.requestId!,
      correlation_id: `ICC-MANUAL-CREW-DOC-${doc.id}-V${doc.current_version}`,
      actor_id: reviewer.userId,
      actor_role: reviewer.role,
      organisation_id: doc.organisation_id,
      resource_id: doc.id,
      event_type: approved ? 'ICC_MANUAL_CREW_DOCUMENT_APPROVED' : 'ICC_MANUAL_CREW_DOCUMENT_REJECTED',
      previous_state: previous,
      resulting_state: doc.status,
      outcome: 'SUCCESS',
      failure_reason: null,
    });
    sendSuccess(res, 200, {
      resource_type: resourceType,
      resource_id: doc.id,
      status: doc.status,
      reviewer_note: note,
      reviewed_at: now,
    }, req.requestId);
  },
);
