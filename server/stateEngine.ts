import type { AuthenticatedContext } from './auth.ts';
import { hasPermission } from './auth.ts';
import { computeExpiryTier, store, syncDocumentExpirations } from './store.ts';
import type {
  AircraftRecord,
  CrewDocument,
  FinancialAccountApplication,
  KycApplication,
  MissionEngagement,
  MissionReusableDocument,
  OperatingBase,
  OperatorDocument,
  PayoutDestination,
  PersonnelRecord,
  ResourceControls,
  RestrictionItem,
  WithdrawalRequest,
} from './types.ts';

export function isAcceptedDocStatus(status: string): boolean {
  return status === 'VERIFIED' || status === 'ACCEPTED';
}

export function isDocNonExpired(expiresAt: string | null | undefined): boolean {
  if (!expiresAt) return true;
  return computeExpiryTier(expiresAt).alertTier !== 'EXPIRED';
}

export function isDocumentCurrentlyValid(doc: { status: string; expires_at: string }): boolean {
  return isAcceptedDocStatus(doc.status) && isDocNonExpired(doc.expires_at);
}

export function computeCrewCredentialState(person: PersonnelRecord): {
  credential_readiness: 'READY' | 'PENDING_REVIEW' | 'ACTION_REQUIRED';
  credential_summary: string;
  crew_documents: CrewDocument[];
} {
  syncDocumentExpirations(person.organisation_id);
  const docs = store.crewDocuments.filter(
    (c) =>
      c.organisation_id === person.organisation_id &&
      c.stakeholder_id === person.id &&
      c.status !== 'SUPERSEDED',
  );

  const requiredForRole = store.documentRequirements.filter(
    (r) =>
      r.active &&
      r.scope === 'pilot' &&
      r.mandatory &&
      (!r.applicable_roles || r.applicable_roles.includes(person.role)),
  );

  if (docs.some((d) => ['EXPIRED', 'REJECTED', 'REQUIRES_RESUBMISSION', 'PROCESSING_FAILED'].includes(d.status) || !isDocNonExpired(d.expires_at))) {
    return {
      credential_readiness: 'ACTION_REQUIRED',
      credential_summary: 'One or more crew credentials need attention or renewal.',
      crew_documents: docs,
    };
  }

  const allReqSatisfied =
    requiredForRole.length === 0
      ? docs.some((d) => isDocumentCurrentlyValid(d))
      : requiredForRole.every((req) =>
          docs.some((d) => d.document_type === req.doc_type && isDocumentCurrentlyValid(d)),
        );

  if (allReqSatisfied) {
    return {
      credential_readiness: 'READY',
      credential_summary: 'All required crew licences and medical records are active.',
      crew_documents: docs,
    };
  }

  if (docs.some((d) => ['PROCESSING', 'REVIEW_REQUIRED', 'VALIDATION_PASSED', 'SUBMITTED', 'UNDER_REVIEW'].includes(d.status))) {
    return {
      credential_readiness: 'PENDING_REVIEW',
      credential_summary: 'Crew credentials have been submitted and are awaiting compliance approval.',
      crew_documents: docs,
    };
  }

  return {
    credential_readiness: 'ACTION_REQUIRED',
    credential_summary: 'Mandatory crew licence or medical certificate is still missing.',
    crew_documents: docs,
  };
}

export function computeMissionReusableDocuments(msn: MissionEngagement): MissionReusableDocument[] {
  syncDocumentExpirations(msn.organisation_id);
  const reusable: MissionReusableDocument[] = [];

  const orgDocs = store.documents.filter(
    (d) =>
      d.organisation_id === msn.organisation_id &&
      d.scope === 'operator' &&
      d.status !== 'SUPERSEDED' &&
      isDocumentCurrentlyValid(d),
  );

  for (const doc of orgDocs) {
    const req = store.documentRequirements.find(
      (r) => r.doc_type === doc.document_type && r.reusable_for_missions,
    );
    if (req) {
      reusable.push({
        document_type: doc.document_type,
        source_scope: 'operator',
        source_document_id: doc.id,
        title: doc.title,
        document_number: doc.document_number,
        expires_at: doc.expires_at,
        status: doc.status,
        reused_without_reupload: true,
      });
    }
  }

  if (msn.assigned_aircraft_id) {
    const ac = store.aircraft.find(
      (a) => a.id === msn.assigned_aircraft_id && a.organisation_id === msn.organisation_id,
    );
    const activeAuth = ac
      ? store.operatorAircraftAuthorizations.find(
          (auth) =>
            auth.operator_id === msn.organisation_id &&
            auth.aircraft_uuid === ac.uuid &&
            auth.status === 'ACTIVE' &&
            isDocNonExpired(auth.valid_until),
        )
      : null;

    if (ac && activeAuth) {
      const fleetDocs = store.documents.filter(
        (d) =>
          d.organisation_id === msn.organisation_id &&
          d.scope === 'fleet' &&
          (d.aircraft_id === ac.id || d.aircraft_uuid === ac.uuid) &&
          d.status !== 'SUPERSEDED' &&
          isDocumentCurrentlyValid(d),
      );

      for (const doc of fleetDocs) {
        const req = store.documentRequirements.find(
          (r) => r.doc_type === doc.document_type && r.reusable_for_missions,
        );
        if (req) {
          reusable.push({
            document_type: doc.document_type,
            source_scope: 'fleet',
            source_document_id: doc.id,
            title: doc.title,
            document_number: doc.document_number,
            expires_at: doc.expires_at,
            status: doc.status,
            reused_without_reupload: true,
          });
        }
      }
    }
  }

  return reusable;
}

export function getOrganisationBalances(organisationId: string) {
  const entries = store.ledgerEntries.filter((e) => e.organisation_id === organisationId);
  const totalSettledCredits = entries
    .filter((e) => e.entry_type === 'MISSION_PAYOUT_CREDIT')
    .reduce((acc, e) => acc + Number(e.amount), 0);

  const activeReservedWithdrawals = store.withdrawals
    .filter(
      (w) =>
        w.organisation_id === organisationId &&
        [
          'REQUESTED',
          'VALIDATING',
          'RESERVED',
          'APPROVED',
          'SUBMITTED',
          'PROCESSING',
          'UNKNOWN_PROVIDER_OUTCOME',
          'RECONCILIATION_REQUIRED',
        ].includes(w.status),
    )
    .reduce((acc, w) => acc + Number(w.amount), 0);

  const settledWithdrawals = store.withdrawals
    .filter((w) => w.organisation_id === organisationId && w.status === 'SETTLED')
    .reduce((acc, w) => acc + Number(w.amount), 0);

  const pendingMissionPayouts = store.missionPayouts
    .filter((p) => p.organisation_id === organisationId && p.status !== 'SETTLED' && p.status !== 'FAILED')
    .reduce((acc, p) => acc + Number(p.payable_amount), 0);

  const availableBalance = Math.max(
    0,
    totalSettledCredits - settledWithdrawals - activeReservedWithdrawals,
  );

  return {
    currency: 'USD',
    available_balance: availableBalance.toFixed(2),
    reserved_balance: activeReservedWithdrawals.toFixed(2),
    pending_balance: pendingMissionPayouts.toFixed(2),
    settled_withdrawals: settledWithdrawals.toFixed(2),
    total_mission_earnings_settled: totalSettledCredits.toFixed(2),
  };
}

export function computeRestrictions(organisationId: string): RestrictionItem[] {
  const org = store.organisations.find((o) => o.id === organisationId);
  if (!org) return [];

  syncDocumentExpirations(organisationId);

  const items: RestrictionItem[] = [];
  const docs = store.documents.filter((d) => d.organisation_id === organisationId);
  const bases = store.bases.filter((b) => b.organisation_id === organisationId);
  const fleet = store.aircraft.filter((a) => a.organisation_id === organisationId);
  const kyc = store.kycApplications.find((k) => k.organisation_id === organisationId);

  for (const doc of docs) {
    if (doc.status === 'SUPERSEDED') continue;
    const exp = computeExpiryTier(doc.expires_at);
    if (
      ['EXPIRED', 'REJECTED', 'REQUIRES_RESUBMISSION', 'PROCESSING_FAILED'].includes(doc.status) ||
      exp.alertTier === 'EXPIRED'
    ) {
      items.push({
        id: `rst_${doc.id}`,
        code: `DOC_${doc.status}`,
        domain: doc.aircraft_id ? 'FLEET' : 'AVIATION',
        severity: doc.aircraft_id ? 'WARNING' : 'BLOCKING',
        title: `${doc.title} requires replacement`,
        reason:
          doc.rejection_reason || `Document status is ${doc.status} (expires ${doc.expires_at}).`,
        required_action: 'SUBMIT_REPLACEMENT_DOCUMENT',
        affected_resource_id: doc.id,
      });
    } else if (['REVIEW_REQUIRED', 'VALIDATION_PASSED'].includes(doc.status)) {
      items.push({
        id: `rst_rev_${doc.id}`,
        code: `DOC_${doc.status}`,
        domain: doc.aircraft_id ? 'FLEET' : 'AVIATION',
        severity: 'WARNING',
        title:
          doc.status === 'REVIEW_REQUIRED'
            ? `${doc.title} needs compliance review`
            : `${doc.title} awaiting compliance approval`,
        reason:
          doc.rejection_reason ||
          (doc.status === 'REVIEW_REQUIRED'
            ? 'We could not confidently verify some extracted fields. Manual compliance review is required.'
            : 'Details matched submitted records and are queued for final compliance acceptance.'),
        required_action: doc.status === 'REVIEW_REQUIRED' ? 'REVIEW_DOCUMENT_DETAILS' : 'AWAIT_COMPLIANCE_APPROVAL',
        affected_resource_id: doc.id,
      });
    } else if (exp.alertTier !== 'VALID') {
      items.push({
        id: `rst_exp_${doc.id}`,
        code: `DOC_EXPIRING_${exp.alertTier}`,
        domain: doc.aircraft_id ? 'FLEET' : 'AVIATION',
        severity: 'WARNING',
        title: `${doc.title} expires in ${exp.daysRemaining} day${exp.daysRemaining === 1 ? '' : 's'}`,
        reason: `Renewal recommended prior to ${doc.expires_at}.`,
        required_action: 'SUBMIT_REPLACEMENT_DOCUMENT',
        affected_resource_id: doc.id,
      });
    }
  }

  if (!bases.some((b) => b.status === 'VERIFIED')) {
    items.push({
      id: `rst_base_${organisationId}`,
      code: 'NO_VERIFIED_BASE',
      domain: 'AVIATION',
      severity: 'BLOCKING',
      title: 'No verified operating base',
      reason: 'At least one verified primary operating base is required for operational eligibility.',
      required_action: 'VERIFY_OPERATING_BASE',
      affected_resource_id: organisationId,
    });
  }

  for (const ac of fleet) {
    if (ac.authorisation_status !== 'VERIFIED') {
      items.push({
        id: `rst_ac_${ac.id}`,
        code: `AIRCRAFT_${ac.authorisation_status}`,
        domain: 'FLEET',
        severity: 'WARNING',
        title: `Aircraft ${ac.registration} authorisation is ${ac.authorisation_status}`,
        reason: ac.authorisation_reason || 'Aircraft lacks verified operational authorisation.',
        required_action: 'RESOLVE_AIRCRAFT_AUTHORISATION',
        affected_resource_id: ac.id,
      });
    }
    if (ac.maintenance_status !== 'MAINTENANCE_READY') {
      items.push({
        id: `rst_mnt_${ac.id}`,
        code: `MAINTENANCE_${ac.maintenance_status}`,
        domain: 'MAINTENANCE',
        severity: 'WARNING',
        title: `Aircraft ${ac.registration} maintenance status: ${ac.maintenance_status}`,
        reason: ac.reported_defects || 'Aircraft requires maintenance release clearance.',
        required_action: 'SUBMIT_MAINTENANCE_RELEASE',
        affected_resource_id: ac.id,
      });
    }
  }

  if (!kyc || kyc.status !== 'VERIFIED') {
    items.push({
      id: `rst_kyc_${organisationId}`,
      code: `OFIC_KYC_${kyc ? kyc.status : 'NOT_STARTED'}`,
      domain: 'OFIC',
      severity: 'BLOCKING',
      title: 'Company financial verification not completed',
      reason: 'Financial account applications and payouts remain locked until financial verification is approved.',
      required_action: kyc ? 'COMPLETE_OFIC_KYC' : 'START_OFIC_KYC',
      affected_resource_id: kyc ? kyc.id : organisationId,
    });
  }

  return items;
}

export function computeReadinessAndEligibility(organisationId: string) {
  const org = store.organisations.find((o) => o.id === organisationId);
  syncDocumentExpirations(organisationId);

  const docs = store.documents.filter((d) => d.organisation_id === organisationId && d.status !== 'SUPERSEDED');
  const bases = store.bases.filter((b) => b.organisation_id === organisationId);
  const fleet = store.aircraft.filter((a) => a.organisation_id === organisationId);
  const kyc = store.kycApplications.find((k) => k.organisation_id === organisationId);
  const dvas = store.financialAccounts.filter((f) => f.organisation_id === organisationId);
  const restrictions = computeRestrictions(organisationId);

  // Only ACCEPTED / VERIFIED AND non-expired documents satisfy compliance!
  const aocVerified = docs.some(
    (d) => d.document_type === 'AIR_OPERATOR_CERTIFICATE' && isDocumentCurrentlyValid(d),
  );
  const insVerified = docs.some(
    (d) => d.document_type === 'INSURANCE_CERTIFICATE' && isDocumentCurrentlyValid(d),
  );
  const verifiedBase = bases.some((b) => b.status === 'VERIFIED');
  const readyAircraft = fleet.filter(
    (a) => a.authorisation_status === 'VERIFIED' && a.maintenance_status === 'MAINTENANCE_READY',
  );
  const kycVerified = kyc?.status === 'VERIFIED';
  const dvaIssued = dvas.some((d) => d.status === 'ISSUED' || d.status === 'ACTIVE');
  const orgActive = org?.standing === 'ACTIVE';

  const internalScore = store.internalContexts[organisationId]?.internal_oii_band_raw ?? 78;
  const integrityThresholdMet = internalScore >= 75;
  const integrityBand = internalScore >= 90 ? 'A' : internalScore >= 75 ? 'B' : 'C';

  const aviationCompliant = aocVerified && insVerified && verifiedBase && readyAircraft.length > 0;
  const ormEligible = Boolean(orgActive && aviationCompliant && integrityThresholdMet);
  const financialReady = Boolean(kycVerified && dvaIssued);

  const checks = [
    aocVerified,
    insVerified,
    verifiedBase,
    readyAircraft.length > 0,
    Boolean(kycVerified),
    dvaIssued,
  ];
  const readinessPercentage = Math.round(
    (checks.filter(Boolean).length / checks.length) * 100,
  );

  if (org && org.onboarded_by_broker_id && ormEligible && org.broker_attribution_status === 'PENDING_QUALIFICATION') {
    org.broker_attribution_status = 'QUALIFIED';
    org.earned_broker_attribution_id = `ATTR-${org.id.slice(-4).toUpperCase()}-QUAL`;
    org.broker_commission_status = 'PENDING_COMMERCIAL_APPROVAL';
  }

  const attentionDoc = docs.find(
    (d) =>
      ['EXPIRED', 'REJECTED', 'REQUIRES_RESUBMISSION', 'PROCESSING_FAILED'].includes(d.status) ||
      !isDocNonExpired(d.expires_at),
  );
  const reviewNeededDoc = docs.find((d) => d.status === 'REVIEW_REQUIRED');
  const expiringDoc = docs.find((d) => {
    const tier = computeExpiryTier(d.expires_at);
    return isAcceptedDocStatus(d.status) && tier.alertTier !== 'VALID' && tier.alertTier !== 'EXPIRED';
  });
  const pendingDocReview = docs.some((d) =>
    ['PROCESSING', 'VALIDATION_PENDING', 'SUBMITTED', 'UNDER_REVIEW', 'VALIDATION_PASSED'].includes(d.status),
  );
  const orgMissions = store.missions.filter((m) => m.organisation_id === organisationId);
  const openOffer = orgMissions.find((m) =>
    ['OPEN', 'QUOTED', 'AWAITING_OPERATOR_RESPONSE'].includes(m.status),
  );
  const activeMission = orgMissions.find((m) => m.status === 'ACCEPTED');
  const pendingRecovery = activeMission?.recovery_requests.some((r) => !r.response);
  const pendingWithdrawal = store.withdrawals.find(
    (w) =>
      w.organisation_id === organisationId &&
      ['REQUESTED', 'VALIDATING', 'RESERVED', 'PROCESSING', 'RECONCILIATION_REQUIRED'].includes(
        w.status,
      ),
  );
  const dvaInProgress = dvas.some((d) =>
    ['SUBMITTED', 'PROVIDER_REVIEW', 'PROVIDER_PENDING'].includes(d.status),
  );
  const kycInProgress = Boolean(
    kyc && ['SUBMITTED', 'PROVIDER_REVIEW', 'RESUBMITTED', 'UNDER_REVIEW'].includes(kyc.status),
  );

  let nextStep: {
    code: string;
    title: string;
    what_happened: string;
    what_it_means: string;
    what_to_do_next: string;
    action_label: string;
    permitted_action: string;
    target_tab: 'overview' | 'company' | 'compliance' | 'fleet' | 'missions' | 'finance' | 'activity';
    severity: 'ready' | 'processing' | 'attention' | 'restricted';
  };

  if (!org || org.aoc_number === 'PENDING' || org.registered_address === 'Pending Profile Completion') {
    nextStep = {
      code: 'COMPANY_PROFILE_INCOMPLETE',
      title: 'Complete your company profile',
      what_happened: 'Your registered company details are still incomplete.',
      what_it_means: 'We need your company registration and contact details before reviewing operations.',
      what_to_do_next: 'Add your company address, country, and operating certificate details.',
      action_label: 'Continue setup',
      permitted_action: 'COMPLETE_COMPANY_PROFILE',
      target_tab: 'company',
      severity: 'attention',
    };
  } else if (attentionDoc) {
    nextStep = {
      code: 'DOCUMENT_ATTENTION_REQUIRED',
      title: 'One document needs your attention',
      what_happened: `Your ${attentionDoc.title} requires a clear, current replacement.`,
      what_it_means: 'While this certificate is out of date or could not be processed, affected operations remain paused.',
      what_to_do_next: 'Upload a valid replacement document for review.',
      action_label: 'Upload replacement document',
      permitted_action: 'UPLOAD_REPLACEMENT_DOCUMENT',
      target_tab: attentionDoc.aircraft_id ? 'fleet' : 'compliance',
      severity: 'attention',
    };
  } else if (reviewNeededDoc) {
    nextStep = {
      code: 'DOCUMENT_REVIEW_REQUIRED',
      title: 'A document needs manual review',
      what_happened: `We could not confidently verify some information on ${reviewNeededDoc.title}.`,
      what_it_means: 'Our compliance review team will inspect your submission, or you can upload a clearer copy.',
      what_to_do_next: 'Check the validation notes or upload an updated copy.',
      action_label: 'Review document',
      permitted_action: 'VIEW_COMPLIANCE',
      target_tab: reviewNeededDoc.aircraft_id ? 'fleet' : 'compliance',
      severity: 'attention',
    };
  } else if (!aocVerified || !insVerified) {
    nextStep = pendingDocReview
      ? {
          code: 'DOCUMENTS_UNDER_REVIEW',
          title: 'Your documents are being reviewed',
          what_happened: 'Your company certificates have been received and scanned.',
          what_it_means: 'Final acceptance by our aviation compliance team is required before activation.',
          what_to_do_next: 'Check your document progress or add any remaining records.',
          action_label: 'View progress',
          permitted_action: 'VIEW_COMPLIANCE',
          target_tab: 'compliance',
          severity: 'processing',
        }
      : {
          code: 'DOCUMENTS_MISSING',
          title: 'Some documents are still required',
          what_happened: 'Required company aviation certificates are not yet approved.',
          what_it_means: 'Approved operating and insurance certificates are needed before missions can start.',
          what_to_do_next: 'Upload your Air Operator Certificate and current insurance certificate.',
          action_label: 'Upload documents',
          permitted_action: 'SUBMIT_DOCUMENTS',
          target_tab: 'compliance',
          severity: 'attention',
        };
  } else if (!verifiedBase || readyAircraft.length === 0) {
    nextStep = {
      code: 'FLEET_READINESS_INCOMPLETE',
      title: 'Your aircraft or base information needs attention',
      what_happened: !verifiedBase
        ? 'An approved operating base is still required.'
        : 'At least one aircraft needs verified authorisation and maintenance clearance.',
      what_it_means: 'Your fleet is not yet cleared for upcoming mission opportunities.',
      what_to_do_next: 'Check your operating bases, aircraft records, and maintenance releases.',
      action_label: 'Review fleet & bases',
      permitted_action: 'REVIEW_FLEET',
      target_tab: 'fleet',
      severity: 'attention',
    };
  } else if (!kycVerified) {
    nextStep = kycInProgress
      ? {
          code: 'FINANCIAL_VERIFICATION_INPROGRESS',
          title: 'Your company verification is in progress',
          what_happened: 'Your company financial details have been submitted.',
          what_it_means: 'Our financial verification partner is reviewing your ownership and company records.',
          what_to_do_next: 'You can track verification progress under Finance.',
          action_label: 'View verification status',
          permitted_action: 'VIEW_FINANCE',
          target_tab: 'finance',
          severity: 'processing',
        }
      : {
          code: 'FINANCIAL_VERIFICATION_INCOMPLETE',
          title: 'Complete your company verification',
          what_happened: 'Your company financial verification has not been completed yet.',
          what_it_means: 'To receive payments through 15D Wings™, we need to verify your company’s financial information.',
          what_to_do_next: 'Confirm your beneficial owners, source of funds, and submit for verification.',
          action_label: 'Continue verification',
          permitted_action: 'SUBMIT_KYC_APPLICATION',
          target_tab: 'finance',
          severity: 'attention',
        };
  } else if (!dvaIssued) {
    nextStep = dvaInProgress
      ? {
          code: 'FINANCIAL_ACCOUNT_PENDING',
          title: 'Your account application is processing',
          what_happened: 'Your financial account application has been sent to our banking partner.',
          what_it_means: 'Your account is not ready until the provider confirms issuance.',
          what_to_do_next: 'Check your Finance page for issuance updates.',
          action_label: 'View application',
          permitted_action: 'VIEW_FINANCE',
          target_tab: 'finance',
          severity: 'processing',
        }
      : {
          code: 'FINANCIAL_ACCOUNT_REQUIRED',
          title: 'Set up your financial account',
          what_happened: 'Your company verification is complete, and you can now request a settlement account.',
          what_it_means: 'A dedicated receiving account lets you accept mission payouts cleanly.',
          what_to_do_next: 'Choose an account currency and submit your application.',
          action_label: 'Apply for account',
          permitted_action: 'APPLY_FINANCIAL_ACCOUNT',
          target_tab: 'finance',
          severity: 'attention',
        };
  } else if (pendingRecovery) {
    nextStep = {
      code: 'MISSION_CONFIRMATION_NEEDED',
      title: 'Please confirm your mission readiness',
      what_happened: `Mission ${activeMission?.mission_reference} requires an updated readiness confirmation.`,
      what_it_means: 'Confirming quickly helps keep the schedule on track.',
      what_to_do_next: 'Open Missions and respond to the readiness check.',
      action_label: 'Respond now',
      permitted_action: 'RESPOND_RECOVERY_REQUEST',
      target_tab: 'missions',
      severity: 'attention',
    };
  } else if (openOffer) {
    nextStep = {
      code: 'NEW_MISSION_OPPORTUNITY',
      title:
        openOffer.status === 'OPEN'
          ? 'A new opportunity is available'
          : 'Your response is required',
      what_happened: `Mission ${openOffer.mission_reference} (${openOffer.departure_airport} → ${openOffer.arrival_airport}) is open for your response.`,
      what_it_means: 'You can review the route, submit a quotation, or accept the offer before the deadline.',
      what_to_do_next: 'Open Missions to review the details and choose your response.',
      action_label: 'Review mission',
      permitted_action: 'REVIEW_MISSION_OFFER',
      target_tab: 'missions',
      severity: 'attention',
    };
  } else if (expiringDoc) {
    const daysLeft = computeExpiryTier(expiringDoc.expires_at).daysRemaining;
    nextStep = {
      code: 'DOCUMENT_EXPIRING_SOON',
      title: 'Review your expiring certificates',
      what_happened: `${expiringDoc.title} expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'}.`,
      what_it_means: 'Uploading a renewal early prevents any interruption to mission eligibility.',
      what_to_do_next: 'Upload an updated certificate under Compliance.',
      action_label: 'Review documents',
      permitted_action: 'UPLOAD_REPLACEMENT_DOCUMENT',
      target_tab: 'compliance',
      severity: 'attention',
    };
  } else if (activeMission) {
    nextStep = {
      code: 'MISSION_ACTIVE',
      title: 'Your engagement is in progress',
      what_happened: `Mission ${activeMission.mission_reference} (${activeMission.departure_airport} → ${activeMission.arrival_airport}) is currently active.`,
      what_it_means: 'Keep your operational updates and mission documents current as you prepare for flight.',
      what_to_do_next: 'View your active mission checklist and submit any required updates.',
      action_label: 'View mission',
      permitted_action: 'VIEW_ACTIVE_MISSION',
      target_tab: 'missions',
      severity: 'ready',
    };
  } else if (pendingWithdrawal) {
    nextStep = {
      code: 'WITHDRAWAL_PROCESSING',
      title: 'Your withdrawal is being processed',
      what_happened: `Withdrawal of ${pendingWithdrawal.amount} ${pendingWithdrawal.currency} is awaiting settlement confirmation.`,
      what_it_means: 'The funds are safely reserved until the transfer completes.',
      what_to_do_next: 'Check your Finance page for payment updates.',
      action_label: 'View withdrawal',
      permitted_action: 'VIEW_FINANCE',
      target_tab: 'finance',
      severity: 'processing',
    };
  } else if (ormEligible) {
    nextStep = {
      code: 'READY_FOR_OPPORTUNITIES',
      title: 'You are ready for mission opportunities',
      what_happened: 'All company, aviation, fleet, and financial requirements are in order.',
      what_it_means: 'Your organisation may be considered for suitable mission opportunities.',
      what_to_do_next: 'Watch Missions for new offers or keep your fleet records up to date.',
      action_label: 'View missions',
      permitted_action: 'VIEW_MISSIONS',
      target_tab: 'missions',
      severity: 'ready',
    };
  } else {
    nextStep = {
      code: 'OPERATOR_ATTENTION_REQUIRED',
      title: 'Your operator profile needs attention',
      what_happened: 'Some requirements are preventing your account from receiving missions.',
      what_it_means: 'Completing the outstanding checks restores full eligibility.',
      what_to_do_next: 'Review the checklist to see what needs attention.',
      action_label: 'Review requirements',
      permitted_action: 'REVIEW_REQUIREMENTS',
      target_tab: 'compliance',
      severity: 'restricted',
    };
  }

  return {
    operator_id: organisationId,
    organisation_standing: org?.standing ?? 'ONBOARDING',
    onboarding_status:
      aviationCompliant && financialReady ? 'COMPLETE' : 'IN_PROGRESS',
    sections: {
      corporate_profile: org && org.aoc_number !== 'PENDING' ? 'COMPLETE' : 'PENDING',
      documents: aocVerified && insVerified ? 'VERIFIED' : 'PENDING',
      bases: verifiedBase ? 'VERIFIED' : 'PENDING',
      fleet: fleet.some((a) => a.authorisation_status === 'VERIFIED') ? 'VERIFIED' : 'PENDING',
      maintenance: readyAircraft.length > 0 ? 'READY' : 'PENDING',
      compliance: kycVerified ? 'VERIFIED' : 'PENDING',
    },
    aviation_compliance_status: aviationCompliant ? 'AVIATION_COMPLIANT' : 'ACTION_REQUIRED',
    financial_readiness_status: financialReady
      ? 'FINANCIAL_READY'
      : kycVerified
      ? 'DVA_PENDING'
      : 'KYC_INCOMPLETE',
    orm_eligible: ormEligible,
    orm_eligibility_status: ormEligible ? 'ELIGIBLE' : 'NOT_ELIGIBLE',
    orm_eligibility_note: ormEligible
      ? 'Your current operator requirements have been met. You may be considered for suitable mission opportunities.'
      : 'Your account is not yet ready for mission opportunities. Please complete the highlighted requirements below.',
    next_step: nextStep,
    requirements: {
      operator_verified: orgActive,
      documents_ready: aocVerified && insVerified,
      base_verified: verifiedBase,
      aircraft_authorised: fleet.some((a) => a.authorisation_status === 'VERIFIED'),
      maintenance_ready: readyAircraft.length > 0,
      integrity_threshold_met: integrityThresholdMet,
      suspension_clear: org?.standing !== 'SUSPENDED' && org?.standing !== 'CLOSED',
    },
    readiness_percentage: readinessPercentage,
    ready_aircraft_count: readyAircraft.length,
    total_aircraft_count: fleet.length,
    oii_operator_summary: {
      integrity_status:
        org?.standing === 'SUSPENDED'
          ? 'SUSPENDED'
          : restrictions.some((r) => r.severity === 'BLOCKING')
          ? 'RESTRICTED'
          : 'ACTIVE',
      integrity_band: integrityBand,
      score: internalScore,
      last_evaluated_at: org?.updated_at ?? new Date().toISOString(),
      factors: {
        document_compliance: aocVerified && insVerified ? 'PASS' : 'ACTION_REQUIRED',
        mission_reliability: internalScore >= 85 ? 'STRONG' : 'GOOD',
        acknowledgement_reliability: 'GOOD',
        operational_follow_through: readyAircraft.length > 0 ? 'GOOD' : 'LIMITED',
      },
      appeal_available: restrictions.some((r) => r.severity === 'BLOCKING'),
    },
    restrictions,
  };
}

export function computeClosureBlockers(organisationId: string): string[] {
  const blockers: string[] = [];
  const activeMissions = store.missions.filter(
    (m) =>
      m.organisation_id === organisationId &&
      ['AWAITING_OPERATOR_RESPONSE', 'ACCEPTED'].includes(m.status),
  );
  if (activeMissions.length > 0) {
    blockers.push(`${activeMissions.length} active or awaiting mission engagement(s) must conclude first.`);
  }

  const pendingWithdrawals = store.withdrawals.filter(
    (w) =>
      w.organisation_id === organisationId &&
      !['SETTLED', 'REJECTED', 'FAILED', 'CANCELLED', 'REVERSED'].includes(w.status),
  );
  if (pendingWithdrawals.length > 0) {
    blockers.push(`${pendingWithdrawals.length} pending or reserved withdrawal(s) remain unresolved.`);
  }

  const pendingPayouts = store.missionPayouts.filter(
    (p) => p.organisation_id === organisationId && !['SETTLED', 'FAILED'].includes(p.status),
  );
  if (pendingPayouts.length > 0) {
    blockers.push(`${pendingPayouts.length} pending mission payout statement(s) require settlement.`);
  }

  return blockers;
}

export function envelopeDocument(doc: OperatorDocument, auth: AuthenticatedContext): ResourceControls<OperatorDocument> {
  syncDocumentExpirations(doc.organisation_id);
  const canSubmit = hasPermission(auth, 'SUBMIT_DOCUMENTS');
  const permitted_actions: string[] = ['VIEW_REQUIREMENTS'];
  if (canSubmit && doc.status !== 'SUPERSEDED') {
    permitted_actions.push('UPLOAD_REPLACEMENT_DOCUMENT');
  }
  const required_actions: string[] = [];
  if (['EXPIRED', 'REJECTED', 'REQUIRES_RESUBMISSION', 'PENDING', 'PROCESSING_FAILED'].includes(doc.status)) {
    required_actions.push('SUBMIT_VALID_DOCUMENT_VERSION');
  }

  let actionable = 'Document approved and active.';
  if (doc.rejection_reason) {
    actionable = doc.rejection_reason;
  } else if (doc.status === 'PROCESSING') {
    actionable = 'We are reading your document.';
  } else if (doc.status === 'REVIEW_REQUIRED') {
    actionable = 'We could not confidently verify some information. Our review process is required.';
  } else if (doc.status === 'VALIDATION_PASSED') {
    actionable = 'The information on your document matches the details submitted. Awaiting final compliance approval.';
  } else if (['SUBMITTED', 'UNDER_REVIEW'].includes(doc.status)) {
    actionable = 'Your document has been submitted for compliance review.';
  } else if (doc.status === 'PROCESSING_FAILED') {
    actionable = 'We could not read this file cleanly. Please upload a clearer PDF or image.';
  }

  return {
    resource_id: doc.id,
    status: doc.status,
    permitted_actions,
    required_actions,
    restriction: doc.rejection_reason,
    operator_actionable_reason: actionable,
    deadline: doc.expires_at,
    last_updated_at: doc.updated_at,
    data: doc,
  };
}

export function envelopeBase(base: OperatingBase, auth: AuthenticatedContext): ResourceControls<OperatingBase> {
  const canManage = hasPermission(auth, 'MANAGE_BASES');
  const permitted_actions: string[] = [];
  if (canManage && base.status !== 'SUSPENDED') {
    permitted_actions.push('UPDATE_BASE_CONTACT', 'ATTACH_BASE_DOCUMENT');
    if (base.status === 'REJECTED') permitted_actions.push('REQUEST_BASE_REVERIFY');
  }
  return {
    resource_id: base.id,
    status: base.status,
    permitted_actions,
    required_actions: base.status === 'REJECTED' ? ['CORRECT_BASE_AUTHORISATION'] : [],
    restriction: base.rejection_reason,
    operator_actionable_reason:
      base.status === 'VERIFIED'
        ? 'Base verified against aviation registry.'
        : 'Base verification is managed by our compliance team.',
    deadline: null,
    last_updated_at: base.updated_at,
    data: base,
  };
}

export function envelopeAircraft(ac: AircraftRecord, auth: AuthenticatedContext): ResourceControls<AircraftRecord> {
  const canFleet = hasPermission(auth, 'MANAGE_FLEET');
  const canMaint = hasPermission(auth, 'SUBMIT_MAINTENANCE');
  const permitted_actions: string[] = ['VIEW_AUTHORISATIONS'];
  if (canFleet && ac.authorisation_status !== 'SUSPENDED') {
    permitted_actions.push('UPDATE_AIRCRAFT_RECORD', 'SUBMIT_AUTHORISATION_EVIDENCE');
  }
  if (canMaint) {
    permitted_actions.push('SUBMIT_MAINTENANCE_RELEASE');
  }
  const required_actions: string[] = [];
  if (ac.authorisation_status !== 'VERIFIED') required_actions.push('RESOLVE_AIRCRAFT_AUTHORISATION');
  if (ac.maintenance_status !== 'MAINTENANCE_READY') required_actions.push('SUBMIT_PART145_RELEASE');

  return {
    resource_id: ac.id,
    status: `${ac.authorisation_status} · ${ac.maintenance_status}`,
    permitted_actions,
    required_actions,
    restriction: ac.authorisation_reason || ac.reported_defects,
    operator_actionable_reason:
      ac.authorisation_reason ||
      ac.reported_defects ||
      'Aircraft authorised and cleared for eligible missions.',
    deadline: ac.next_inspection_due,
    last_updated_at: ac.updated_at,
    data: ac,
  };
}

export function envelopeKyc(kyc: KycApplication, auth: AuthenticatedContext): ResourceControls<KycApplication> {
  const canKyc = hasPermission(auth, 'SUBMIT_KYC');
  const permitted_actions: string[] = [];
  if (canKyc && ['NOT_STARTED', 'DRAFT', 'REJECTED', 'ADDITIONAL_INFORMATION_REQUIRED', 'EXPIRED'].includes(kyc.status)) {
    permitted_actions.push('SUBMIT_KYC_APPLICATION', 'ADD_KYC_PARTY', 'SUBMIT_KYC_EVIDENCE');
    if (kyc.status === 'ADDITIONAL_INFORMATION_REQUIRED') {
      permitted_actions.push('SUBMIT_ADDITIONAL_INFO');
    }
  } else if (canKyc && ['SUBMITTED', 'PROVIDER_REVIEW', 'RESUBMITTED'].includes(kyc.status)) {
    permitted_actions.push('SUBMIT_KYC_EVIDENCE');
  }

  return {
    resource_id: kyc.id,
    status: kyc.status,
    permitted_actions,
    required_actions: kyc.status === 'VERIFIED' ? [] : ['AWAIT_OR_COMPLETE_OFIC_VERIFICATION'],
    restriction: kyc.rejection_reason || kyc.additional_info_request,
    operator_actionable_reason:
      kyc.rejection_reason ||
      kyc.additional_info_request ||
      (kyc.status === 'VERIFIED'
        ? 'Company financial verification approved. Settlement accounts unlocked.'
        : 'Verification status updates arrive from our financial verification partner.'),
    deadline: kyc.expires_at,
    last_updated_at: kyc.updated_at,
    data: kyc,
  };
}

export function envelopeDva(dva: FinancialAccountApplication, auth: AuthenticatedContext, kycVerifiedOverride?: boolean): ResourceControls<FinancialAccountApplication> {
  const kyc = store.kycApplications.find((k) => k.organisation_id === dva.organisation_id);
  const kycVerified = typeof kycVerifiedOverride === 'boolean' ? kycVerifiedOverride : kyc?.status === 'VERIFIED';
  const canApply = hasPermission(auth, 'APPLY_FINANCIAL_ACCOUNT');

  const permitted_actions: string[] = [];
  if (canApply && kycVerified && ['BLOCKED_KYC', 'READY_FOR_SUBMISSION', 'REJECTED'].includes(dva.status)) {
    permitted_actions.push('SUBMIT_DVA_APPLICATION');
  }

  return {
    resource_id: dva.id,
    status: dva.status,
    permitted_actions,
    required_actions: !kycVerified
      ? ['COMPLETE_OFIC_KYC_FIRST']
      : ['ISSUED', 'ACTIVE'].includes(dva.status)
      ? []
      : ['AWAIT_PROVIDER_ISSUANCE'],
    restriction: !kycVerified ? 'Company financial verification is required first.' : dva.rejection_reason,
    operator_actionable_reason: !kycVerified
      ? 'Company financial verification must be approved before account issuance.'
      : ['ISSUED', 'ACTIVE'].includes(dva.status)
      ? 'Receiving settlement account issued.'
      : 'Banking partner is reviewing your account application.',
    deadline: null,
    last_updated_at: dva.updated_at,
    data: dva,
  };
}

export function envelopeDestination(dest: PayoutDestination, auth: AuthenticatedContext): ResourceControls<PayoutDestination> {
  const canEdit = hasPermission(auth, 'EDIT_PAYOUT_DESTINATION');
  const permitted_actions: string[] = [];
  if (canEdit && ['UNVERIFIED', 'REJECTED'].includes(dest.status)) {
    permitted_actions.push('INITIATE_DESTINATION_VERIFICATION');
  }
  return {
    resource_id: dest.id,
    status: dest.status,
    permitted_actions,
    required_actions: dest.status === 'VERIFIED' ? [] : ['VERIFY_DESTINATION_OWNERSHIP'],
    restriction: dest.rejection_reason,
    operator_actionable_reason:
      dest.status === 'VERIFIED'
        ? 'Destination verified and eligible for approved withdrawals.'
        : 'Unverified destinations cannot be used for financial withdrawals.',
    deadline: null,
    last_updated_at: dest.updated_at,
    data: dest,
  };
}

export function envelopeMission(msn: MissionEngagement, auth: AuthenticatedContext): ResourceControls<MissionEngagement> {
  const deadlinePassed = new Date(msn.response_deadline).getTime() < Date.now();
  const orgReady = computeReadinessAndEligibility(msn.organisation_id);
  const canQuote = hasPermission(auth, 'SUBMIT_QUOTE');
  const canAck = hasPermission(auth, 'ACKNOWLEDGE_MISSION');
  const canEvidence = hasPermission(auth, 'SUBMIT_MISSION_EVIDENCE');

  const permitted_actions: string[] = ['VIEW_MISSION_TIMELINE'];
  if (
    canQuote &&
    ['OPEN', 'QUOTED'].includes(msn.status) &&
    !deadlinePassed &&
    orgReady.orm_eligible
  ) {
    permitted_actions.push('SUBMIT_QUOTE', 'SUBMIT_AVAILABILITY');
  }
  if (
    canAck &&
    ['OPEN', 'QUOTED', 'AWAITING_OPERATOR_RESPONSE'].includes(msn.status) &&
    !deadlinePassed &&
    orgReady.orm_eligible
  ) {
    permitted_actions.push('ACCEPT_OFFER', 'DECLINE_OFFER');
  }
  if (canAck && msn.status === 'ACCEPTED' && !msn.commitment_confirmed) {
    permitted_actions.push('CONFIRM_COMMITMENT');
  }
  if (canEvidence && msn.status === 'ACCEPTED') {
    permitted_actions.push(
      'SUBMIT_MISSION_EVIDENCE',
      'SEND_HEARTBEAT',
      'LOG_EXECUTION_EVENT',
      'REPORT_INCIDENT',
    );
  }
  if (msn.recovery_requests.some((r) => !r.response)) {
    permitted_actions.push('RESPOND_RECOVERY_REQUEST');
  }

  let actionableReason = 'Engagement active.';
  if (msn.pivot_recovery_state === 'HOLD_AND_VERIFY') {
    actionableReason =
      'Confirmation under review: mission requires verification before proceeding.';
  } else if (msn.pivot_operator_notice) {
    actionableReason = msn.pivot_operator_notice;
  } else if (deadlinePassed && ['OPEN', 'QUOTED', 'AWAITING_OPERATOR_RESPONSE'].includes(msn.status)) {
    actionableReason = 'Response window has closed; offer can no longer be accepted.';
  } else if (!orgReady.orm_eligible) {
    actionableReason = 'Outstanding account requirements must be resolved before mission actions.';
  }

  const reusableDocs = computeMissionReusableDocuments(msn);

  return {
    resource_id: msn.id,
    status: msn.status,
    permitted_actions,
    required_actions:
      msn.status === 'OPEN'
        ? ['SUBMIT_QUOTE_OR_ACKNOWLEDGE']
        : msn.status === 'ACCEPTED'
        ? ['MAINTAIN_MISSION_ASSURANCE_EVIDENCE']
        : [],
    restriction:
      msn.pivot_recovery_state !== 'NORMAL' && msn.pivot_recovery_state !== 'CLOSED'
        ? `Operations support: ${msn.pivot_recovery_state}`
        : null,
    operator_actionable_reason: actionableReason,
    deadline: msn.pivot_response_deadline || msn.response_deadline,
    last_updated_at: msn.updated_at,
    data: {
      ...msn,
      reusable_compliance_docs: reusableDocs,
    },
  };
}

export function envelopeWithdrawal(wd: WithdrawalRequest, auth: AuthenticatedContext): ResourceControls<WithdrawalRequest> {
  const canCancel = hasPermission(auth, 'CANCEL_WITHDRAWAL');
  const permitted_actions: string[] = [];
  if (canCancel && ['REQUESTED', 'VALIDATING', 'RESERVED'].includes(wd.status)) {
    permitted_actions.push('CANCEL_WITHDRAWAL');
  }
  return {
    resource_id: wd.id,
    status: wd.status,
    permitted_actions,
    required_actions: ['UNKNOWN_PROVIDER_OUTCOME', 'RECONCILIATION_REQUIRED'].includes(wd.status)
      ? ['AWAIT_PROVIDER_RECONCILIATION']
      : [],
    restriction: wd.failure_reason || wd.reconciliation_note,
    operator_actionable_reason:
      wd.reconciliation_note ||
      wd.failure_reason ||
      (wd.status === 'SETTLED'
        ? 'Withdrawal settled and confirmed by payment rail.'
        : 'Funds are reserved safely until transfer settles.'),
    deadline: null,
    last_updated_at: wd.updated_at,
    data: wd,
  };
}
