import { Router, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.ts';
import { sendError, sendSuccess } from '../auth.ts';
import { requireIccPermission } from '../iccAuth.ts';
import { createAuditEvent, store, syncDocumentExpirations } from '../store.ts';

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
      }));

    const queue = [...documents, ...crewDocuments].sort((a, b) =>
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

iccComplianceRouter.post(
  '/manual-review/:resourceType/:resourceId/decision',
  requireIccPermission('DOCUMENT_REVIEW'),
  (req: AuthenticatedRequest, res: Response) => {
    const resourceType = String(req.params.resourceType || '');
    const resourceId = String(req.params.resourceId || '').trim();
    const decision = String(req.body?.decision || '').trim().toUpperCase();
    const note = String(req.body?.note || '').trim();

    if (!['operator_document', 'crew_document'].includes(resourceType)) {
      sendError(res, 400, 'MANUAL_REVIEW_RESOURCE_INVALID', 'Only operator and crew compliance documents can be reviewed through this endpoint.', req.requestId);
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
