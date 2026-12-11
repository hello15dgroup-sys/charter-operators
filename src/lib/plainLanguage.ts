import type { GlassMode, OperatorRole } from '../types/occ';

export function getGreeting(): string {
  const hr = new Date().getHours();
  if (hr < 12) return 'Good morning';
  if (hr < 18) return 'Good afternoon';
  return 'Good evening';
}

export function getFirstName(fullName?: string): string {
  if (!fullName) return 'Operator';
  const parts = fullName.trim().split(/\s+/);
  const first = parts[0] === 'Capt.' || parts[0] === 'Captain' ? parts[1] || parts[0] : parts[0];
  return first || 'Operator';
}

export function getDisplayCompanyName(legalName?: string, tradingName?: string): string {
  const candidate = (legalName || tradingName || '').trim();
  if (!candidate || candidate === 'Pending Profile Completion') {
    return 'Your Operator Account';
  }
  return candidate;
}

export function humanizeRole(role: OperatorRole | string): string {
  const map: Record<string, string> = {
    ORG_OWNER: 'Account Owner',
    ADMIN: 'Administrator',
    OPS_MANAGER: 'Operations Manager',
    COMPLIANCE_OFFICER: 'Compliance Officer',
    FINANCE_OFFICER: 'Finance Officer',
    READ_ONLY: 'Viewer',
  };
  return map[role] || 'Team Member';
}

export function humanizeDocumentType(docType: string): string {
  const map: Record<string, string> = {
    AIR_OPERATOR_CERTIFICATE: 'Air Operator Certificate (AOC)',
    OPERATIONS_SPECIFICATIONS: 'Operations Specifications',
    INSURANCE_CERTIFICATE: 'Aviation Insurance Certificate',
    DANGEROUS_GOODS_APPROVAL: 'Dangerous Goods Approval',
    CERTIFICATE_OF_AIRWORTHINESS: 'Certificate of Airworthiness',
    AIRCRAFT_REGISTRATION_CERT: 'Aircraft Registration Certificate',
    AIRWORTHINESS_REVIEW_CERTIFICATE: 'Airworthiness Review Certificate',
    RADIO_LICENCE: 'Aircraft Radio Licence',
    MAINTENANCE_RELEASE: 'Maintenance Release (CRS)',
    PILOT_LICENCE: 'Pilot Licence (ATPL / CPL)',
    MEDICAL_CERTIFICATE: 'Class 1 Aviation Medical',
    TYPE_RATING_ENDORSEMENT: 'Type Rating & Proficiency',
    ENGINEER_LICENCE: 'Maintenance Engineer Licence',
    OVERFLIGHT_PERMIT: 'Overflight & Landing Permit',
    CREW_MANIFEST: 'Crew Manifest',
    FLIGHT_PLAN_FILING: 'Operational Flight Plan',
    POST_FLIGHT_TECH_LOG: 'Post-Flight Sector Log',
    AIRCRAFT_READY: 'Aircraft Readiness Confirmation',
    WHEELS_UP_LOG: 'Departure Log',
  };
  return map[docType] || docType.replace(/_/g, ' ');
}

export function humanizeValidationFeedback(decision?: string | null): string {
  switch (decision) {
    case 'CONSISTENT_WITH_SUBMITTED_DETAILS':
      return 'The information on your document matches the details submitted.';
    case 'MISMATCH_FOUND':
      return 'Some dates or details on the file differ from your records. Compliance review or replacement is needed.';
    case 'REJECTED_INVALID_DOCUMENT':
      return 'The uploaded file does not match the selected document requirement.';
    case 'REVIEW_REQUIRED':
      return 'We could not confidently verify some information. Our review process is required.';
    case 'NOT_REQUESTED':
      return 'We could not read the uploaded file cleanly. Please upload a clearer PDF or image.';
    default:
      return 'We are reading your document.';
  }
}

export function humanizeStatus(status?: string | null): {
  label: string;
  mode: GlassMode;
} {
  const s = (status || '').toUpperCase();
  if (!s) return { label: 'Not started', mode: 'locked' };

  const exact: Record<string, { label: string; mode: GlassMode }> = {
    ELIGIBLE: { label: 'Operationally eligible', mode: 'emerald' },
    NOT_ELIGIBLE: { label: 'Not yet ready', mode: 'amber' },
    ACTIVE: { label: 'Active', mode: 'emerald' },
    ONBOARDING: { label: 'Onboarding', mode: 'amber' },
    AVIATION_COMPLIANT: { label: 'Approved', mode: 'emerald' },
    FINANCIAL_READY: { label: 'Ready', mode: 'emerald' },
    DVA_PENDING: { label: 'Account pending', mode: 'blue' },
    KYC_INCOMPLETE: { label: 'Verification needed', mode: 'amber' },
    VERIFIED: { label: 'Accepted', mode: 'emerald' },
    READY: { label: 'Ready', mode: 'emerald' },
    ISSUED: { label: 'Ready', mode: 'emerald' },
    COMPLETE: { label: 'Complete', mode: 'emerald' },
    COMPLETED: { label: 'Completed', mode: 'emerald' },
    SETTLED: { label: 'Confirmed', mode: 'emerald' },
    MAINTENANCE_READY: { label: 'Cleared for service', mode: 'emerald' },
    ACCEPTED: { label: 'Accepted', mode: 'emerald' },
    CONCLUDED: { label: 'Completed', mode: 'emerald' },
    QUALIFIED: { label: 'Qualified', mode: 'emerald' },
    NORMAL: { label: 'On track', mode: 'emerald' },
    HOT_READY: { label: 'Ready for departure', mode: 'emerald' },
    PREPARING: { label: 'Preparing', mode: 'blue' },
    NOT_READY: { label: 'Preparing', mode: 'amber' },
    DELAYED: { label: 'Delayed', mode: 'amber' },
    UNAVAILABLE: { label: 'Unavailable', mode: 'crimson' },

    UPLOAD_PENDING: { label: 'Waiting for upload', mode: 'amber' },
    EXTRACTED: { label: 'Reading complete', mode: 'blue' },
    VALIDATION_PENDING: { label: 'Checking details', mode: 'blue' },
    VALIDATION_PASSED: { label: 'Details matched · Awaiting approval', mode: 'blue' },
    REVIEW_REQUIRED: { label: 'Manual review needed', mode: 'amber' },
    PROCESSING_FAILED: { label: 'Could not read file', mode: 'crimson' },
    SUPERSEDED: { label: 'Replaced by newer version', mode: 'locked' },

    NOT_STARTED: { label: 'Not started', mode: 'locked' },
    DRAFT: { label: 'In progress', mode: 'blue' },
    PENDING: { label: 'Pending', mode: 'amber' },
    SUBMITTED: { label: 'Submitted', mode: 'blue' },
    UNDER_REVIEW: { label: 'Under review', mode: 'blue' },
    PROVIDER_REVIEW: { label: 'In review', mode: 'blue' },
    PROVIDER_PENDING: { label: 'Processing', mode: 'blue' },
    RESUBMITTED: { label: 'Under review', mode: 'blue' },
    VERIFICATION_PENDING: { label: 'Verification in progress', mode: 'blue' },
    PENDING_RELEASE: { label: 'Awaiting clearance', mode: 'blue' },
    PENDING_REVIEW: { label: 'Awaiting approval', mode: 'blue' },
    PROCESSING: { label: 'Reading document', mode: 'blue' },
    SETTLEMENT_PENDING: { label: 'Awaiting confirmation', mode: 'blue' },
    RESERVED: { label: 'Processing', mode: 'blue' },
    REQUESTED: { label: 'Received', mode: 'blue' },
    VALIDATING: { label: 'Checking details', mode: 'blue' },

    OPEN: { label: 'New opportunity', mode: 'amber' },
    QUOTED: { label: 'Quotation sent', mode: 'blue' },
    AWAITING_OPERATOR_RESPONSE: { label: 'Response needed', mode: 'amber' },
    ACTION_REQUIRED: { label: 'Action required', mode: 'amber' },
    REQUIRES_RESUBMISSION: { label: 'Needs replacement', mode: 'amber' },
    ADDITIONAL_INFORMATION_REQUIRED: { label: 'More details needed', mode: 'amber' },
    RECONCILIATION_REQUIRED: { label: 'Checking payment status', mode: 'amber' },
    UNKNOWN_PROVIDER_OUTCOME: { label: 'Checking payment status', mode: 'amber' },
    HOLD_AND_VERIFY: { label: 'Confirmation under review', mode: 'amber' },
    RECOVERY_REQUESTED: { label: 'Confirmation required', mode: 'amber' },
    REPLACEMENT_IN_PROGRESS: { label: 'Reassignment in progress', mode: 'blue' },
    WARNING: { label: 'Attention needed', mode: 'amber' },
    BLOCKING: { label: 'Action required', mode: 'crimson' },

    REJECTED: { label: 'Could not accept', mode: 'crimson' },
    EXPIRED: { label: 'Expired', mode: 'crimson' },
    DECLINED: { label: 'Declined', mode: 'crimson' },
    CANCELLED: { label: 'Cancelled', mode: 'crimson' },
    FAILED: { label: 'Unsuccessful', mode: 'crimson' },
    SUSPENDED: { label: 'Restricted', mode: 'crimson' },
    RESTRICTED: { label: 'Restricted', mode: 'crimson' },
    AOG_DEFECT: { label: 'Maintenance issue', mode: 'crimson' },
    REVOKED: { label: 'Access removed', mode: 'crimson' },
    NONE: { label: 'Active account', mode: 'emerald' },
    PENDING_ACTIVE_MISSIONS: { label: 'Waiting for active missions', mode: 'amber' },
    PENDING_FINANCIAL_CLOSURE: { label: 'Waiting for payments to settle', mode: 'amber' },
  };

  if (exact[s]) return exact[s];

  if (s.includes('VERIFIED') || s.includes('READY') || s.includes('SETTLED') || s.includes('ACCEPTED')) {
    return { label: 'Accepted', mode: 'emerald' };
  }
  if (s.includes('REVIEW') || s.includes('SUBMITTED') || s.includes('PENDING') || s.includes('PROCESSING')) {
    return { label: 'Processing', mode: 'blue' };
  }
  if (s.includes('REQUIRED') || s.includes('EXPIR')) {
    return { label: 'Action required', mode: 'amber' };
  }
  if (s.includes('REJECT') || s.includes('FAIL') || s.includes('RESTRICT') || s.includes('SUSPEND')) {
    return { label: 'Restricted', mode: 'crimson' };
  }
  return { label: status!.replace(/_/g, ' '), mode: 'blue' };
}

export function translateRestrictionToThreePart(reason: string, title: string, requiredAction: string): {
  whatHappened: string;
  whatItMeans: string;
  whatToDoNext: string;
  targetTab: 'company' | 'compliance' | 'fleet' | 'finance';
} {
  const lower = `${title} ${reason} ${requiredAction}`.toLowerCase();
  if (lower.includes('insurance') || lower.includes('document') || lower.includes('certificate') || lower.includes('resubmission') || lower.includes('review')) {
    return {
      whatHappened: title.replace(/requires resubmission|requires replacement/i, 'needs an updated copy'),
      whatItMeans: 'While this document is missing, expired, or awaiting review, affected approvals remain paused.',
      whatToDoNext: 'Upload a clear, valid replacement document or await compliance review.',
      targetTab: 'compliance',
    };
  }
  if (lower.includes('base') || lower.includes('aircraft') || lower.includes('maintenance')) {
    return {
      whatHappened: title.replace(/authorisation is.*/i, 'needs approval').replace(/maintenance status.*/i, 'needs maintenance clearance'),
      whatItMeans: 'Your aircraft or base information is not yet cleared for upcoming missions.',
      whatToDoNext: 'Review your fleet and maintenance records and submit any missing approvals.',
      targetTab: 'fleet',
    };
  }
  if (lower.includes('kyc') || lower.includes('ofic') || lower.includes('financial') || lower.includes('dva')) {
    return {
      whatHappened: 'Your company financial verification is still incomplete.',
      whatItMeans: 'We need to confirm your company financial details before activating payments and withdrawals.',
      whatToDoNext: 'Open Finance to complete your verification and account setup.',
      targetTab: 'finance',
    };
  }
  return {
    whatHappened: title,
    whatItMeans: 'Some account activities may wait until this item is resolved.',
    whatToDoNext: 'Review and update your company records.',
    targetTab: 'compliance',
  };
}

export function friendlyAccessCodeError(code: string): string {
  switch (code) {
    case 'ACCESS_CODE_EXPIRED':
      return 'This invitation has expired. Please request a new one.';
    case 'ACCESS_CODE_ALREADY_REDEEMED':
      return 'This invitation code has already been used.';
    case 'ACCESS_CODE_REVOKED':
      return 'This invitation is no longer active. Please contact 15D Wings™.';
    default:
      return 'This code could not be verified. Please check it and try again.';
  }
}

export function friendlyBackendMessage(message: string): string {
  return message
    .replace(/\bOFIC\b/g, 'company financial')
    .replace(/\bORM\b/g, 'operational')
    .replace(/\bOII\b/g, 'reliability')
    .replace(/\bDVA\b/g, 'settlement account')
    .replace(/\bKYC\b/g, 'verification')
    .replace(/\bICC\b/g, 'compliance team')
    .replace(/\bPivot\b/g, 'operations support')
    .replace(/CONSISTENT_WITH_SUBMITTED_DETAILS/g, 'details matched submitted records')
    .replace(/RECONCILIATION_REQUIRED/g, 'checking payment status')
    .replace(/HOLD_AND_VERIFY/g, 'confirmation under review')
    .replace(/MAINTENANCE_READY/g, 'cleared for service');
}
