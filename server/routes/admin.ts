import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import {
  hashPassword,
  issueSessionToken,
  requirePlatformAdmin,
  sendError,
  sendSuccess,
  type AuthenticatedRequest,
} from '../auth.ts';
import {
  isMailerConfigured,
  sendAccessCodeInvitationEmail,
} from '../services/mailer.ts';
import { getPersistenceDiagnostics } from '../services/persistence.ts';
import { listSupabaseOperatorAccessCodes } from '../services/operatorAccessCodes.ts';
import { computeReadinessAndEligibility } from '../stateEngine.ts';
import { createAuditEvent, store, syncDocumentExpirations } from '../store.ts';

export const adminRouter = Router();

// One-time first-run Platform Admin bootstrap (only active when 0 platform admins exist)
adminRouter.post('/bootstrap', (req, res) => {
  const existingAdmin = store.users.some((u) => u.is_platform_admin);
  if (existingAdmin) {
    sendError(
      res,
      409,
      'PLATFORM_ADMIN_ALREADY_CONFIGURED',
      'A 15D Platform Administrator account has already been configured. Please sign in.',
    );
    return;
  }

  const email = String(req.body?.email || '').trim().toLowerCase();
  const fullName = String(req.body?.full_name || '').trim();
  const password = String(req.body?.password || '');

  if (!email || !fullName || password.length < 8) {
    sendError(
      res,
      400,
      'INVALID_BOOTSTRAP_INPUT',
      'Valid email, full name, and password (min 8 characters) are required.',
    );
    return;
  }

  if (store.users.some((u) => u.email === email)) {
    sendError(res, 409, 'EMAIL_ALREADY_REGISTERED', 'Email address is already registered.');
    return;
  }

  const userId = `adm_${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  store.users.push({
    id: userId,
    email,
    first_name: fullName.split(' ')[0] || 'Platform',
    last_name: fullName.split(' ').slice(1).join(' ') || 'Admin',
    full_name: fullName,
    phone: '',
    password_hash: hashPassword(password),
    email_verified: true,
    email_verify_token: null,
    password_reset_token: null,
    mfa_enabled: false,
    is_platform_admin: true,
    created_at: now,
  });

  const token = issueSessionToken(userId, '__PLATFORM__', req.headers['user-agent']);
  sendSuccess(res, 201, {
    token,
    user: {
      id: userId,
      email,
      full_name: fullName,
      is_platform_admin: true,
      organisation_id: '__PLATFORM__',
    },
  });
});

adminRouter.use(requirePlatformAdmin);

adminRouter.get('/overview', async (req: AuthenticatedRequest, res: Response) => {
  const orgSummaries = store.organisations.map((org) => ({
    organisation: org,
    readiness: computeReadinessAndEligibility(org.id),
  }));

  const supabaseCodes = await listSupabaseOperatorAccessCodes();
  const existingExternalIds = new Set(
    store.accessCodes.map((c) => c.external_row_id).filter(Boolean),
  );
  const existingCodes = new Set(store.accessCodes.map((c) => c.code.toUpperCase()));
  const mergedAccessCodes = [
    ...store.accessCodes,
    ...supabaseCodes.filter(
      (sc) =>
        (!sc.external_row_id || !existingExternalIds.has(sc.external_row_id)) &&
        !existingCodes.has(sc.code.toUpperCase()),
    ),
  ];

  sendSuccess(
    res,
    200,
    {
      diagnostics: {
        ...getPersistenceDiagnostics(),
        mailerConfigured: isMailerConfigured(),
      },
      access_codes: mergedAccessCodes,
      organisations: orgSummaries,
      documents: store.documents.filter((d) => d.status !== 'SUPERSEDED'),
      crew_documents: store.crewDocuments.filter((d) => d.status !== 'SUPERSEDED'),
      bases: store.bases,
      aircraft: store.aircraft,
      personnel: store.personnel,
      kyc_applications: store.kycApplications,
      financial_accounts: store.financialAccounts,
      payout_destinations: store.payoutDestinations,
      missions: store.missions,
      mission_payouts: store.missionPayouts,
      withdrawals: store.withdrawals,
    },
    req.requestId,
  );
});

adminRouter.post('/access-codes', async (req: AuthenticatedRequest, res: Response) => {
  const intendedEmail = String(req.body?.intended_email || '').trim().toLowerCase() || null;
  const intendedOperatorName =
    String(req.body?.intended_operator_name || '').trim() || 'Invited Airline Operator';
  const operatorCategory = 'AIRCRAFT_OPERATOR' as const;
  const validDays = Math.max(1, Math.min(90, Number(req.body?.valid_days || 14)));
  const customCode = String(req.body?.code || '').trim().toUpperCase();

  const generated =
    customCode ||
    `15D-${crypto.randomBytes(2).toString('hex').toUpperCase()}-${crypto
      .randomBytes(2)
      .toString('hex')
      .toUpperCase()}`;

  if (store.accessCodes.some((c) => c.code === generated)) {
    sendError(res, 409, 'ACCESS_CODE_EXISTS', 'That access code already exists.', req.requestId);
    return;
  }

  const expiresAt = new Date(Date.now() + validDays * 86400_000).toISOString();
  const record = {
    id: `ac_code_${crypto.randomUUID().slice(0, 8)}`,
    code: generated,
    operator_category: operatorCategory,
    status: 'ISSUED' as const,
    intended_email: intendedEmail,
    intended_operator_name: intendedOperatorName,
    issuing_authority_ref: `ADM-${req.auth!.userId}`,
    broker_id: null,
    expires_at: expiresAt,
    redeemed_at: null,
    redeemed_by_email: null,
    organisation_id: null,
  };
  store.accessCodes.unshift(record);

  let mailResult = { dispatched: false, reason: 'No recipient email supplied' };
  if (intendedEmail) {
    const sent = await sendAccessCodeInvitationEmail({
      to: intendedEmail,
      operatorName: intendedOperatorName,
      accessCode: generated,
      expiresAt,
      category: operatorCategory,
    });
    mailResult = { dispatched: sent.dispatched, reason: sent.reason || '' };
  }

  sendSuccess(
    res,
    201,
    {
      access_code: record,
      mail_dispatched: mailResult.dispatched,
      mail_notice: mailResult.dispatched
        ? `Invitation emailed to ${intendedEmail}.`
        : mailResult.reason || 'Share the access code directly with the operator.',
    },
    req.requestId,
  );
});

adminRouter.post('/access-codes/:id/revoke', (req: AuthenticatedRequest, res: Response) => {
  const code = store.accessCodes.find((c) => c.id === req.params.id);
  if (!code) {
    sendError(res, 404, 'ACCESS_CODE_NOT_FOUND', 'Access code not found.', req.requestId);
    return;
  }
  code.status = 'REVOKED';
  sendSuccess(res, 200, code, req.requestId);
});

adminRouter.post('/missions', (req: AuthenticatedRequest, res: Response) => {
  const organisationId = String(req.body?.organisation_id || '').trim();
  const departureAirport = String(req.body?.departure_airport || '').trim().toUpperCase();
  const arrivalAirport = String(req.body?.arrival_airport || '').trim().toUpperCase();
  const aircraftCategory = String(req.body?.aircraft_category || 'HEAVY').trim().toUpperCase();
  const passengerCount = Math.max(1, Number(req.body?.passenger_count || 6));
  const departureDate = String(req.body?.departure_date || new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10));
  const commercialAmount = String(req.body?.disclosed_commercial_amount || '35000').trim();
  const currency = String(req.body?.currency || 'USD').trim().toUpperCase();
  const requiredCapability = String(req.body?.required_capability || 'IFR / International Charter').trim();

  const org = store.organisations.find((o) => o.id === organisationId);
  if (!org) {
    sendError(res, 404, 'ORGANISATION_NOT_FOUND', 'Target operator not found.', req.requestId);
    return;
  }
  if (!departureAirport || !arrivalAirport) {
    sendError(res, 400, 'INVALID_ROUTE', 'Departure and arrival airport codes are required.', req.requestId);
    return;
  }

  const now = new Date().toISOString();
  const missionRef = `15D-FLT-${Math.floor(1000 + Math.random() * 8999)}`;
  const mission = {
    id: `msn_${crypto.randomUUID().slice(0, 8)}`,
    organisation_id: org.id,
    mission_reference: missionRef,
    departure_airport: departureAirport,
    arrival_airport: arrivalAirport,
    aircraft_category: aircraftCategory,
    passenger_count: passengerCount,
    departure_date: departureDate,
    operating_window_start: `${departureDate}T08:00:00Z`,
    operating_window_end: `${departureDate}T20:00:00Z`,
    required_capability: requiredCapability,
    disclosed_commercial_amount: commercialAmount,
    currency,
    response_deadline: new Date(Date.now() + 2 * 86400_000).toISOString(),
    status: 'OPEN' as const,
    assigned_aircraft_id: null,
    availability_confirmed: false,
    commitment_confirmed: false,
    latest_heartbeat: null,
    execution_events: [],
    quotes: [],
    acknowledgement_decision: null,
    acknowledgement_at: null,
    decline_reason_code: null,
    pivot_recovery_state: 'NORMAL' as const,
    pivot_operator_notice: null,
    pivot_response_deadline: null,
    recovery_requests: [],
    incidents: [],
    evidence: [],
    activity_log: [
      {
        id: `act_${crypto.randomUUID().slice(0, 6)}`,
        timestamp: now,
        event: `Mission opportunity ${missionRef} (${departureAirport} -> ${arrivalAirport}) published by 15D Sourcing.`,
        actor: req.auth!.fullName,
      },
    ],
    updated_at: now,
  };

  store.missions.unshift(mission);
  store.notifications.unshift({
    id: `ntf_${crypto.randomUUID().slice(0, 6)}`,
    organisation_id: org.id,
    category: 'MISSION',
    title: `New Mission Opportunity: ${departureAirport} → ${arrivalAirport}`,
    summary: `Charter offer ${missionRef} for ${commercialAmount} ${currency} is awaiting your response.`,
    resource_ref: mission.id,
    action_required: 'SUBMIT_QUOTE_OR_ACCEPT',
    read: false,
    created_at: now,
  });

  sendSuccess(res, 201, mission, req.requestId);
});

adminRouter.post('/decisions', (req: AuthenticatedRequest, res: Response) => {
  const action = String(req.body?.action || '').trim().toUpperCase();
  const resourceId = String(req.body?.resource_id || '').trim();
  const note = String(req.body?.note || '').trim();
  const now = new Date().toISOString();

  if (action === 'APPROVE_DOCUMENT' || action === 'REJECT_DOCUMENT') {
    const doc = store.documents.find((d) => d.id === resourceId);
    if (!doc) {
      sendError(res, 404, 'DOCUMENT_NOT_FOUND', 'Document not found.', req.requestId);
      return;
    }
    if (action === 'APPROVE_DOCUMENT') {
      doc.status = 'ACCEPTED';
      doc.authenticity_status = 'REGULATORY_AUTHORITY_VERIFIED';
      doc.rejection_reason = null;
      const latest = doc.versions[doc.versions.length - 1];
      if (latest) {
        latest.status = 'ACCEPTED';
        latest.authenticity_status = 'REGULATORY_AUTHORITY_VERIFIED';
        latest.reviewed_at = now;
        latest.reviewer_decision_reason = note || 'Approved by 15D Aviation Compliance Desk.';
      }
      if (doc.latest_intelligence) {
        doc.latest_intelligence.authenticity_status = 'REGULATORY_AUTHORITY_VERIFIED';
      }
    } else {
      doc.status = 'REQUIRES_RESUBMISSION';
      doc.rejection_reason = note || 'Rejected by 15D Aviation Compliance Desk. Please upload a valid replacement.';
    }
    doc.updated_at = now;
    syncDocumentExpirations(doc.organisation_id);
    createAuditEvent({
      request_id: req.requestId!,
      correlation_id: `ADM-DOC-${doc.id}`,
      actor_id: req.auth!.userId,
      actor_role: 'ICC_DESK',
      organisation_id: doc.organisation_id,
      resource_id: doc.id,
      event_type: `PLATFORM_${action}`,
      previous_state: 'UNDER_REVIEW',
      resulting_state: doc.status,
      outcome: 'SUCCESS',
      failure_reason: null,
    });
    sendSuccess(res, 200, doc, req.requestId);
    return;
  }

  if (action === 'APPROVE_CREW_DOCUMENT' || action === 'REJECT_CREW_DOCUMENT') {
    const cdoc = store.crewDocuments.find((c) => c.id === resourceId);
    if (!cdoc) {
      sendError(res, 404, 'CREW_DOCUMENT_NOT_FOUND', 'Crew document not found.', req.requestId);
      return;
    }
    cdoc.status = action === 'APPROVE_CREW_DOCUMENT' ? 'ACCEPTED' : 'REQUIRES_RESUBMISSION';
    cdoc.authenticity_status =
      action === 'APPROVE_CREW_DOCUMENT'
        ? 'REGULATORY_AUTHORITY_VERIFIED'
        : 'NOT_INDEPENDENTLY_VERIFIED';
    cdoc.rejection_reason = action === 'REJECT_CREW_DOCUMENT' ? note || 'Needs replacement.' : null;
    if (cdoc.latest_intelligence) {
      cdoc.latest_intelligence.authenticity_status =
        cdoc.authenticity_status as 'NOT_INDEPENDENTLY_VERIFIED' | 'REGULATORY_AUTHORITY_VERIFIED';
    }
    cdoc.updated_at = now;
    const crew = store.personnel.find((p) => p.id === cdoc.stakeholder_id);
    if (crew) {
      crew.status = action === 'APPROVE_CREW_DOCUMENT' ? 'VERIFIED' : 'SUBMITTED';
      crew.updated_at = now;
    }
    syncDocumentExpirations(cdoc.organisation_id);
    sendSuccess(res, 200, cdoc, req.requestId);
    return;
  }

  if (action === 'VERIFY_BASE' || action === 'REJECT_BASE') {
    const base = store.bases.find((b) => b.id === resourceId);
    if (!base) {
      sendError(res, 404, 'BASE_NOT_FOUND', 'Operating base not found.', req.requestId);
      return;
    }
    base.status = action === 'VERIFY_BASE' ? 'VERIFIED' : 'REJECTED';
    base.rejection_reason = action === 'REJECT_BASE' ? note || 'Base could not be verified.' : null;
    base.updated_at = now;
    sendSuccess(res, 200, base, req.requestId);
    return;
  }

  if (action === 'VERIFY_AIRCRAFT' || action === 'RELEASE_MAINTENANCE' || action === 'FLAG_AOG') {
    const ac = store.aircraft.find((a) => a.id === resourceId);
    if (!ac) {
      sendError(res, 404, 'AIRCRAFT_NOT_FOUND', 'Aircraft not found.', req.requestId);
      return;
    }
    if (action === 'VERIFY_AIRCRAFT') {
      ac.authorisation_status = 'VERIFIED';
      ac.authorisation_reason = null;
    } else if (action === 'RELEASE_MAINTENANCE') {
      ac.maintenance_status = 'MAINTENANCE_READY';
      ac.reported_defects = null;
    } else {
      ac.maintenance_status = 'AOG_DEFECT';
      ac.reported_defects = note || 'Reported technical defect awaiting maintenance release.';
    }
    ac.updated_at = now;
    sendSuccess(res, 200, ac, req.requestId);
    return;
  }

  if (action === 'APPROVE_MISSION_EVIDENCE' || action === 'REJECT_MISSION_EVIDENCE') {
    for (const msn of store.missions) {
      const ev = msn.evidence.find((e) => e.id === resourceId);
      if (ev) {
        ev.status = action === 'APPROVE_MISSION_EVIDENCE' ? 'ACCEPTED' : 'REJECTED';
        ev.reviewer_note = note || `Decision by 15D Desk: ${ev.status}`;
        msn.updated_at = now;
        sendSuccess(res, 200, ev, req.requestId);
        return;
      }
    }
    sendError(res, 404, 'EVIDENCE_NOT_FOUND', 'Mission evidence item not found.', req.requestId);
    return;
  }

  if (action === 'APPROVE_KYC' || action === 'REQUEST_KYC_INFO' || action === 'REJECT_KYC') {
    const kyc = store.kycApplications.find((k) => k.id === resourceId);
    if (!kyc) {
      sendError(res, 404, 'KYC_NOT_FOUND', 'KYC application not found.', req.requestId);
      return;
    }
    if (action === 'APPROVE_KYC') {
      kyc.status = 'VERIFIED';
      kyc.decided_at = now;
      kyc.additional_info_request = null;
      kyc.rejection_reason = null;
    } else if (action === 'REQUEST_KYC_INFO') {
      kyc.status = 'ADDITIONAL_INFORMATION_REQUIRED';
      kyc.additional_info_request = note || 'Provide updated beneficial ownership document.';
    } else {
      kyc.status = 'REJECTED';
      kyc.rejection_reason = note || 'Financial compliance verification was unsuccessful.';
    }
    kyc.updated_at = now;
    sendSuccess(res, 200, kyc, req.requestId);
    return;
  }

  if (action === 'ISSUE_DVA') {
    const dva = store.financialAccounts.find((f) => f.id === resourceId);
    if (!dva) {
      sendError(res, 404, 'DVA_NOT_FOUND', 'Financial account application not found.', req.requestId);
      return;
    }
    dva.status = 'ISSUED';
    dva.issued_at = now;
    dva.issued_account_number_masked = `•••• ${Math.floor(1000 + Math.random() * 8999)}`;
    dva.issued_bank_or_network = dva.network || '15D Partner Settlement Bank';
    dva.updated_at = now;
    sendSuccess(res, 200, dva, req.requestId);
    return;
  }

  if (action === 'VERIFY_DESTINATION' || action === 'REJECT_DESTINATION') {
    const dest = store.payoutDestinations.find((d) => d.id === resourceId);
    if (!dest) {
      sendError(res, 404, 'DESTINATION_NOT_FOUND', 'Payout destination not found.', req.requestId);
      return;
    }
    dest.status = action === 'VERIFY_DESTINATION' ? 'VERIFIED' : 'REJECTED';
    dest.verified_at = action === 'VERIFY_DESTINATION' ? now : null;
    dest.rejection_reason = action === 'REJECT_DESTINATION' ? note || 'Account details could not be verified.' : null;
    dest.updated_at = now;
    sendSuccess(res, 200, dest, req.requestId);
    return;
  }

  if (action === 'COMPLETE_MISSION_AND_CREDIT') {
    const msn = store.missions.find((m) => m.id === resourceId);
    if (!msn) {
      sendError(res, 404, 'MISSION_NOT_FOUND', 'Mission not found.', req.requestId);
      return;
    }
    msn.status = 'CONCLUDED';
    msn.pivot_recovery_state = 'CLOSED';
    msn.updated_at = now;
    const gross = Number(msn.quotes[0]?.quoted_amount || msn.disclosed_commercial_amount || 0);
    const payoutId = `pay_${crypto.randomUUID().slice(0, 8)}`;
    store.missionPayouts.unshift({
      id: payoutId,
      organisation_id: msn.organisation_id,
      mission_id: msn.id,
      mission_reference: msn.mission_reference,
      currency: msn.currency,
      gross_amount: gross.toFixed(2),
      deductions_amount: '0.00',
      payable_amount: gross.toFixed(2),
      payout_type: 'MISSION_PAYOUT',
      status: 'SETTLED',
      provider_reference: `PROV-${payoutId.toUpperCase()}`,
      events: [
        {
          timestamp: now,
          status: 'SETTLED',
          note: note || 'Mission completed and settled by 15D Finance Desk.',
        },
      ],
      settled_at: now,
      updated_at: now,
    });
    store.ledgerEntries.unshift({
      id: `ldg_${crypto.randomUUID().slice(0, 8)}`,
      organisation_id: msn.organisation_id,
      currency: msn.currency,
      entry_type: 'MISSION_PAYOUT_CREDIT',
      reference_id: msn.mission_reference,
      amount: gross.toFixed(2),
      direction: 'CREDIT',
      description: `Settlement for completed mission ${msn.mission_reference}`,
      created_at: now,
    });
    sendSuccess(res, 200, msn, req.requestId);
    return;
  }

  if (action === 'SETTLE_WITHDRAWAL' || action === 'FAIL_WITHDRAWAL') {
    const wd = store.withdrawals.find((w) => w.id === resourceId);
    if (!wd) {
      sendError(res, 404, 'WITHDRAWAL_NOT_FOUND', 'Withdrawal not found.', req.requestId);
      return;
    }
    if (action === 'SETTLE_WITHDRAWAL') {
      wd.status = 'SETTLED';
      wd.provider_reference = `SET-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      wd.events.unshift({
        timestamp: now,
        status: 'SETTLED',
        note: note || 'Payout confirmed by settlement partner.',
      });
      store.ledgerEntries.unshift({
        id: `ldg_${crypto.randomUUID().slice(0, 8)}`,
        organisation_id: wd.organisation_id,
        currency: wd.currency,
        entry_type: 'WITHDRAWAL_SETTLEMENT_DEBIT',
        reference_id: wd.id,
        amount: wd.amount,
        direction: 'DEBIT',
        description: `Settled withdrawal ${wd.id}`,
        created_at: now,
      });
    } else {
      wd.status = 'FAILED';
      wd.failure_reason = note || 'Payout rejected by beneficiary bank.';
      wd.events.unshift({
        timestamp: now,
        status: 'FAILED',
        note: wd.failure_reason,
      });
    }
    wd.updated_at = now;
    sendSuccess(res, 200, wd, req.requestId);
    return;
  }

  sendError(res, 400, 'UNSUPPORTED_ADMIN_ACTION', `Unknown admin decision action: ${action}`, req.requestId);
});
