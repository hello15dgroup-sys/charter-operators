import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  BookOpen,
  Briefcase,
  Building2,
  FileCheck2,
  Landmark,
  LayoutGrid,
  MessageSquare,
  LogOut,
  Plane,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { DocumentPreviewModal } from './components/DocumentPreviewModal';
import { LiquidGlassButton, statusToGlassMode } from './components/LiquidGlassButton';
import { AuthoritativeStateText, NeoCard } from './components/NeumorphicPrimitives';
import { OnboardingWelcomeModal } from './components/OnboardingWelcomeModal';
import { TenantSwitcherModal } from './components/TenantSwitcherModal';
import { ApiError, getAuthToken, occApi, setAuthToken } from './lib/api';
import {
  friendlyBackendMessage,
  getDisplayCompanyName,
  humanizeRole,
  humanizeValidationFeedback,
} from './lib/plainLanguage';
import type {
  ActiveSessionRecord,
  AircraftRecord,
  AuditEvent,
  AuthConfigResponse,
  ClosureStatusInfo,
  DocumentExpirationRecord,
  DocumentIntelligenceSummary,
  DocumentRequirement,
  FinancialAccountApplication,
  FinancialProduct,
  KycApplication,
  LedgerEntry,
  MemberItem,
  MeResponse,
  MissionEngagement,
  MissionPayoutRecord,
  OnboardingReadiness,
  OperatingBase,
  OperatorDocument,
  OperatorNotification,
  OrganisationProfile,
  PayoutDestination,
  PersonnelRecord,
  ResourceControls,
  SandboxPersona,
  WalletBalances,
  WithdrawalRequest,
} from './types/occ';
import { ActivityView } from './views/ActivityView';
import { CommsView } from './views/CommsView';
import { AuthView } from './views/AuthView';
import { CommandDeckView } from './views/CommandDeckView';
import { CompanyView } from './views/CompanyView';
import { ComplianceView } from './views/ComplianceView';
import { FinancialsOficView } from './views/FinancialsOficView';
import { EmptyLegsView } from './views/EmptyLegsView';
import { FleetView } from './views/FleetView';
import { MissionsPivotView } from './views/MissionsPivotView';
import MissionAlertCenter from './components/MissionAlertCenter';
import { PlatformDeskView } from './views/PlatformDeskView';
import { HelpSupportView } from './views/HelpSupportView';

type TabId =
  | 'overview'
  | 'company'
  | 'compliance'
  | 'fleet'
  | 'empty-legs'
  | 'missions'
  | 'communications'
  | 'finance'
  | 'activity'
  | 'help';

interface ToastState {
  title: string;
  message: string;
  mode: 'blue' | 'violet' | 'emerald' | 'amber' | 'crimson';
}

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>('overview');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [previewTarget, setPreviewTarget] = useState<{
    signedPath: string;
    fileName: string;
  } | null>(null);

  const [personas, setPersonas] = useState<SandboxPersona[]>([]);
  const [authConfig, setAuthConfig] = useState<AuthConfigResponse | null>(null);
  const [authDeepLink, setAuthDeepLink] = useState<{
    mode?: 'paired' | 'login' | 'register' | 'reset' | 'mfa-setup';
    email?: string;
    token?: string;
    accessCode?: string;
  }>({});
  const [me, setMe] = useState<MeResponse | null>(null);
  const [organisation, setOrganisation] = useState<OrganisationProfile | null>(null);
  const [onboarding, setOnboarding] = useState<OnboardingReadiness | null>(null);
  const [requirements, setRequirements] = useState<DocumentRequirement[]>([]);
  const [documents, setDocuments] = useState<Array<ResourceControls<OperatorDocument>>>([]);
  const [expirations, setExpirations] = useState<DocumentExpirationRecord[]>([]);
  const [bases, setBases] = useState<Array<ResourceControls<OperatingBase>>>([]);
  const [fleet, setFleet] = useState<Array<ResourceControls<AircraftRecord>>>([]);
  const [personnel, setPersonnel] = useState<PersonnelRecord[]>([]);
  const [missions, setMissions] = useState<Array<ResourceControls<MissionEngagement>>>([]);
  const [kyc, setKyc] = useState<ResourceControls<KycApplication> | null>(null);
  const [products, setProducts] = useState<FinancialProduct[]>([]);
  const [accounts, setAccounts] = useState<Array<ResourceControls<FinancialAccountApplication>>>([]);
  const [destinations, setDestinations] = useState<Array<ResourceControls<PayoutDestination>>>([]);
  const [wallet, setWallet] = useState<WalletBalances | null>(null);
  const [missionPayouts, setMissionPayouts] = useState<MissionPayoutRecord[]>([]);
  const [withdrawals, setWithdrawals] = useState<Array<ResourceControls<WithdrawalRequest>>>([]);
  const [ledger, setLedger] = useState<LedgerEntry[]>([]);
  const [notifications, setNotifications] = useState<OperatorNotification[]>([]);
  const [members, setMembers] = useState<MemberItem[]>([]);
  const [memberActions, setMemberActions] = useState<string[]>([]);
  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);
  const [sessions, setSessions] = useState<ActiveSessionRecord[]>([]);
  const [closureStatus, setClosureStatus] = useState<ClosureStatusInfo | null>(null);
  const [telemetrySeries, setTelemetrySeries] = useState<number[]>([
    72, 76, 74, 80, 82, 79, 85, 88, 84, 81, 86, 89, 85, 83, 84, 83,
  ]);

  // Provision the ORM↔ICC room as soon as an authenticated ORM-linked
  // organisation enters OCC. Room creation must not depend on the user first
  // discovering or opening the Communications tab.
  useEffect(() => {
    if (!me?.user_id || !me.orm_operator_code) return;
    const ormIdentity = me.orm_operator_code;
    const token = getAuthToken();
    if (!token) return;
    let active = true;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const provisionRoom = async () => {
      try {
        const response = await fetch('/api/comms/conversations?scope_type=ORM', {
          headers: {
            Authorization: `Bearer ${token}`,
            'X-15D-ORM-Identity': ormIdentity,
          },
          cache: 'no-store',
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data?.success) {
          console.warn('[15D OCC] ORM↔ICC room provisioning did not complete.', {
            status: response.status,
            code: data?.error?.code || null,
            message: data?.error?.message || 'Unknown communications provisioning failure.',
          });
          if (active) retryTimer = setTimeout(() => void provisionRoom(), 30000);
        }
      } catch (error) {
        console.warn('[15D OCC] ORM↔ICC room provisioning request failed.', error);
        if (active) retryTimer = setTimeout(() => void provisionRoom(), 30000);
      }
    };
    void provisionRoom();
    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [me?.user_id, me?.orm_operator_code]);

  const searchAircraftModels = useCallback(
    (query: string) => occApi.searchAircraftModels(query),
    [],
  );

  const showToast = useCallback(
    (title: string, message: string, mode: ToastState['mode'] = 'blue') => {
      setToast({ title, message: friendlyBackendMessage(message), mode });
      setTimeout(() => {
        setToast((prev) => (prev?.title === title ? null : prev));
      }, 3600);
    },
    [],
  );

  const loadAllOperatorData = useCallback(async (profile?: MeResponse) => {
    setRefreshing(true);
    setWorkspaceError(null);

    const profileForFallback = profile;
    const emptyOrganisation: OrganisationProfile = {
      id: profileForFallback?.organisation_id || '',
      legal_name: '',
      trading_name: profileForFallback?.organisation_name || '',
      registration_number: '',
      incorporation_country: '',
      registered_address: '',
      operational_address: '',
      business_email: '',
      business_phone: '',
      website: '',
      aoc_number: '',
      operating_jurisdictions: [],
      authorised_representatives: [],
      beneficial_owners_summary: '',
      standing: 'UNAVAILABLE',
      onboarded_by_broker_id: null,
      earned_broker_attribution_id: null,
      broker_attribution_status: 'UNAVAILABLE',
      broker_commission_status: 'UNAVAILABLE',
      closure_status: 'UNAVAILABLE',
      closure_reason: null,
      closure_requested_effective_date: null,
      closure_blockers: [],
      updated_at: '',
    };
    const emptyOnboarding: OnboardingReadiness = {
      operator_id: profileForFallback?.operator_id || '',
      organisation_standing: 'UNAVAILABLE',
      onboarding_status: 'UNAVAILABLE',
      sections: {
        corporate_profile: 'UNAVAILABLE',
        documents: 'UNAVAILABLE',
        bases: 'UNAVAILABLE',
        fleet: 'UNAVAILABLE',
        maintenance: 'UNAVAILABLE',
        compliance: 'UNAVAILABLE',
      },
      aviation_compliance_status: 'UNAVAILABLE',
      financial_readiness_status: 'UNAVAILABLE',
      orm_eligible: false,
      orm_eligibility_status: 'UNAVAILABLE',
      orm_eligibility_note: 'Readiness data could not be loaded. Retry workspace sync.',
      next_step: {
        code: 'WORKSPACE_SYNC_REQUIRED',
        title: 'Retry workspace sync',
        what_happened: 'The operator profile is authenticated, but some workspace data is unavailable.',
        what_it_means: 'The unavailable data has not been treated as complete or approved.',
        what_to_do_next: 'Retry the workspace sync before relying on compliance or financial status.',
        action_label: 'Retry sync',
        permitted_action: 'RETRY_WORKSPACE_SYNC',
        target_tab: 'overview',
        severity: 'attention',
      },
      requirements: {},
      readiness_percentage: 0,
      ready_aircraft_count: 0,
      total_aircraft_count: 0,
      oii_operator_summary: {
        integrity_status: 'UNAVAILABLE',
        integrity_band: 'UNAVAILABLE',
        score: 0,
        last_evaluated_at: '',
        factors: {},
        appeal_available: false,
      },
      restrictions: [],
    };
    const unavailableKyc: ResourceControls<KycApplication> = {
      resource_id: 'kyc-unavailable',
      status: 'UNAVAILABLE',
      permitted_actions: [],
      required_actions: [],
      restriction: 'KYC provider status is unavailable. No approval or submission is implied.',
      operator_actionable_reason: null,
      deadline: null,
      last_updated_at: '',
      data: {
        id: '',
        organisation_id: profileForFallback?.organisation_id || '',
        provider_code: '',
        provider_name: '',
        status: 'UNAVAILABLE',
        jurisdiction_code: '',
        legal_entity_name: '',
        registration_number: '',
        application_purpose: '',
        parties: [],
        source_of_funds: '',
        evidence_refs: [],
        provider_reference: null,
        additional_info_request: null,
        rejection_reason: null,
        submitted_at: null,
        decided_at: null,
        expires_at: null,
        updated_at: '',
      },
    };
    const unavailableWallet: WalletBalances = {
      currency: '—',
      available_balance: '—',
      reserved_balance: '—',
      pending_balance: '—',
      settled_withdrawals: '—',
      total_mission_earnings_settled: '—',
      permitted_actions: [],
    };
    const unavailableClosure: ClosureStatusInfo = {
      closure_status: 'UNAVAILABLE',
      reason: 'Closure status could not be loaded.',
      requested_effective_date: null,
      blockers: [],
      retention_notice: 'No closure state has been inferred. Retry workspace sync.',
    };

    // Profile authentication is the critical gate. Dashboard panels are
    // loaded independently so one unrelated 200/error response cannot lock
    // the operator out of their profile and onboarding workspace.
    const tasks = [
      ['organisation', occApi.getOrganisation()],
      ['onboarding readiness', occApi.getOnboardingStatus()],
      ['document requirements', occApi.getDocumentRequirements()],
      ['documents', occApi.getDocuments()],
      ['document expirations', occApi.getDocumentExpirations()],
      ['operating bases', occApi.getBases()],
      ['fleet', occApi.getFleet()],
      ['personnel', occApi.getPersonnel()],
      ['missions', occApi.getEngagements()],
      ['KYC status', occApi.getKycStatus()],
      ['financial products', occApi.getFinancialProducts()],
      ['DVA applications', occApi.getDvaApplications()],
      ['payout destinations', occApi.getDestinations()],
      ['wallet', occApi.getWallet()],
      ['mission payouts', occApi.getMissionPayouts()],
      ['withdrawals', occApi.getWithdrawals()],
      ['ledger', occApi.getTransactions()],
      ['notifications', occApi.getNotifications()],
      ['members', occApi.getMembers()],
      ['audit history', occApi.getAudit()],
      ['active sessions', occApi.getSessions()],
      ['closure status', occApi.getClosureStatus()],
    ] as const;

    try {
      const settled = await Promise.allSettled(tasks.map(([, promise]) => promise));
      const value = <T,>(index: number, fallback: T): T => {
        const result = settled[index];
        return result?.status === 'fulfilled' ? (result.value as T) : fallback;
      };

      const orgRes = value(0, { data: emptyOrganisation });
      const onbRes = value(1, emptyOnboarding);
      const reqRes = value(2, { requirements: [] as DocumentRequirement[] });
      const docsRes = value(3, [] as Array<ResourceControls<OperatorDocument>>);
      const expRes = value(4, { expirations: [] as DocumentExpirationRecord[] });
      const basesRes = value(5, [] as Array<ResourceControls<OperatingBase>>);
      const fleetRes = value(6, [] as Array<ResourceControls<AircraftRecord>>);
      const persRes = value(7, [] as PersonnelRecord[]);
      const missionsRes = value(8, [] as Array<ResourceControls<MissionEngagement>>);
      const kycRes = value(9, unavailableKyc);
      const prodRes = value(10, [] as FinancialProduct[]);
      const accRes = value(11, [] as Array<ResourceControls<FinancialAccountApplication>>);
      const destRes = value(12, [] as Array<ResourceControls<PayoutDestination>>);
      const walletRes = value(13, unavailableWallet);
      const mpRes = value(14, [] as MissionPayoutRecord[]);
      const wdRes = value(15, [] as Array<ResourceControls<WithdrawalRequest>>);
      const txRes = value(16, [] as LedgerEntry[]);
      const ntfRes = value(17, [] as OperatorNotification[]);
      const memRes = value(18, { items: [] as MemberItem[], permitted_actions: [] as string[] });
      const audRes = value(19, [] as AuditEvent[]);
      const sessRes = value(20, [] as ActiveSessionRecord[]);
      const clsRes = value(21, unavailableClosure);

      setOrganisation(orgRes.data || emptyOrganisation);
      setOnboarding(onbRes);
      setRequirements(reqRes.requirements || []);
      setDocuments(docsRes);
      setExpirations(expRes.expirations || []);
      setBases(basesRes);
      setFleet(fleetRes);
      setPersonnel(persRes);
      setMissions(missionsRes);
      setKyc(kycRes);
      setProducts(prodRes);
      setAccounts(accRes);
      setDestinations(destRes);
      setWallet(walletRes);
      setMissionPayouts(mpRes);
      setWithdrawals(wdRes);
      setLedger(txRes);
      setNotifications(ntfRes);
      setMembers(memRes.items || []);
      setMemberActions(memRes.permitted_actions || []);
      setAuditEvents(audRes);
      setSessions(sessRes);
      setClosureStatus(clsRes);
      setTelemetrySeries((prev) => [...prev.slice(1), onbRes.readiness_percentage || 0]);

      const failedSections = tasks
        .map(([label], index) => {
          const result = settled[index];
          if (result?.status !== 'rejected') return null;
          const reason = result.reason instanceof Error ? result.reason.message : 'request failed';
          return `${label}: ${reason.slice(0, 240)}`;
        })
        .filter((value): value is string => Boolean(value));

      if (failedSections.length > 0) {
        const msg = `Some workspace sections could not be synced: ${failedSections.join(' | ')}. Your authenticated operator profile remains available; retry sync before relying on any unavailable status.`;
        setWorkspaceError(msg);
        showToast('Partial Workspace Sync', msg, 'amber');
      } else {
        setWorkspaceError(null);
      }
    } finally {
      setRefreshing(false);
      setLoading(false);
    }
  }, [showToast]);

  const handleAuthenticated = useCallback(async () => {
    setLoading(true);
    setWorkspaceError(null);
    try {
      // Public capability/config metadata is not an authentication dependency.
      // A malformed 200 from /auth/config must never prevent a valid session
      // from hydrating its own operator profile.
      try {
        const cfg = await occApi.getAuthConfig();
        setAuthConfig(cfg);
      } catch {
        // Keep the last known/default UI configuration and continue to /me.
      }
      const meRes = await occApi.getMe();
      if (meRes.organisation_id === '__PLATFORM__') {
        setMe(meRes);
        setLoading(false);
        return;
      }
      if (!meRes.mfa_enabled) {
        setMe(null);
        setAuthDeepLink({ mode: 'mfa-setup', email: meRes.email });
        setLoading(false);
        return;
      }
      setMe(meRes);
      setActiveTab(meRes.sle_required ? 'compliance' : meRes.academy_required ? 'help' : 'overview');
      await loadAllOperatorData(meRes);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Unable to initialize your session.';
      // Keep the newly issued session token. A profile/bootstrap transport
      // failure must not silently destroy a valid authenticated session.
      setMe(null);
      setWorkspaceError(msg);
      showToast('Sign-In Notice', msg, 'crimson');
      setLoading(false);
    }
  }, [loadAllOperatorData, showToast]);

  const handleLogout = useCallback(async () => {
    await occApi.logout();
    setMe(null);
    setOrganisation(null);
    setOnboarding(null);
    setWallet(null);
    setKyc(null);
    setClosureStatus(null);
    setWorkspaceError(null);
    setActiveTab('overview');
    setAuthDeepLink({});
    try {
      const cfg = await occApi.getAuthConfig();
      setAuthConfig(cfg);
    } catch {
      // Keep previous config if refresh fails
    }
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const params = new URLSearchParams(window.location.search);
        const verifyEmailParam = params.get('verify_email') || '';
        const verifyTokenParam = params.get('verify_token') || params.get('token') || '';
        const resetToken = params.get('reset_token') || '';
        const invitedCode = params.get('access_code') || params.get('code') || '';
        const invitedEmail = params.get('email') || params.get('mail') || '';

        if (verifyEmailParam || verifyTokenParam || resetToken || invitedCode || invitedEmail) {
          if (verifyEmailParam || verifyTokenParam) {
            setAuthDeepLink({
              mode: 'login',
              email: verifyEmailParam || invitedEmail,
            });
          } else if (resetToken) {
            setAuthDeepLink({ mode: 'reset', token: resetToken });
          } else {
            setAuthDeepLink({
              mode: 'paired',
              email: invitedEmail,
              accessCode: invitedCode,
            });
          }
          window.history.replaceState({}, document.title, window.location.pathname);
        }

        let cfg: AuthConfigResponse | null = null;
        try {
          cfg = await occApi.getAuthConfig();
          setAuthConfig(cfg);
        } catch {
          // Auth config is optional capability metadata. Session restoration
          // must continue even if this public endpoint is malformed/unavailable.
        }

        if (cfg?.sandbox_enabled) {
          const personaRes = await occApi.getSandboxPersonas();
          setPersonas(personaRes.personas);
          if (
            !getAuthToken() &&
            !resetToken &&
            !invitedCode &&
            personaRes.personas.length > 0
          ) {
            await occApi.switchSandboxPersona(personaRes.personas[0].user_id);
          }
        }

        if (getAuthToken() && !resetToken) {
          try {
            const meRes = await occApi.getMe();
            if (meRes.organisation_id === '__PLATFORM__') {
              setMe(meRes);
              setLoading(false);
              return;
            }
            if (!meRes.mfa_enabled) {
              setAuthDeepLink({ mode: 'mfa-setup', email: meRes.email });
              setLoading(false);
              return;
            }
            setMe(meRes);
            setActiveTab(meRes.sle_required ? 'compliance' : meRes.academy_required ? 'help' : 'overview');
            await loadAllOperatorData(meRes);
            return;
          } catch (err) {
            const msg = err instanceof ApiError ? err.message : 'Unable to restore your operator profile.';
            // A failed profile read is not proof that the session is invalid.
            // Keep the token so the user can retry without signing in again.
            setWorkspaceError(msg);
            showToast('Session Recovery', msg, 'crimson');
          }
        }

        setLoading(false);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to reach 15D Wings™ services.';
        showToast('Connection Notice', msg, 'crimson');
        setLoading(false);
      }
    })();
  }, [loadAllOperatorData, showToast]);

  async function runAction<T>(
    action: () => Promise<T>,
    successTitle: string,
    successMsg: string,
    mode: ToastState['mode'] = 'emerald',
  ): Promise<T | undefined> {
    try {
      const res = await action();
      await loadAllOperatorData(me || undefined);
      showToast(successTitle, successMsg, mode);
      return res;
    } catch (err) {
      const msg =
        err instanceof ApiError ? err.message : 'We could not complete that request right now.';
      showToast('Action Could Not Be Completed', msg, 'crimson');
      return undefined;
    }
  }

  async function runDocumentUploadAction<
    T extends { document_intelligence?: DocumentIntelligenceSummary },
  >(action: () => Promise<T>, defaultTitle: string): Promise<T | undefined> {
    try {
      const res = await action();
      await loadAllOperatorData(me || undefined);
      const intel = res?.document_intelligence;
      const decision = intel?.validation_decision;
      const mode: ToastState['mode'] =
        decision === 'CONSISTENT_WITH_SUBMITTED_DETAILS'
          ? 'blue'
          : decision === 'REJECTED_INVALID_DOCUMENT'
          ? 'crimson'
          : 'amber';
      showToast(defaultTitle, humanizeValidationFeedback(decision), mode);
      return res;
    } catch (err) {
      const msg =
        err instanceof ApiError ? err.message : 'We could not process that document right now.';
      showToast('Document Upload Issue', msg, 'crimson');
      return undefined;
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-[#09090D] flex items-center justify-center p-6">
        <NeoCard className="max-w-md w-full text-center space-y-3 py-10">
          <div className="w-10 h-10 rounded-full neo-icon-btn mx-auto flex items-center justify-center text-sky-300">
            <RefreshCw className="w-4 h-4 animate-spin" />
          </div>
          <div className="font-display-syncopate text-xs text-white">15D Wings™</div>
          <p className="text-xs text-[#9E9CB5]">Connecting to 15D Wings™ command services...</p>
        </NeoCard>
      </div>
    );
  }

  if (!me) {
    return (
      <>
        {toast && (
          <div className="fixed bottom-5 right-5 z-50 max-w-sm w-full pointer-events-none">
            <div className="neo-card p-4 flex items-start gap-3 shadow-2xl">
              <span
                className={`px-2.5 py-1 liquid-glass-pill lg-mode-${toast.mode} text-[10px] shrink-0`}
              >
                ●
              </span>
              <div>
                <div className="text-xs font-medium text-white">{toast.title}</div>
                <div className="text-[11px] text-[#B4B2C8] mt-0.5">{toast.message}</div>
              </div>
            </div>
          </div>
        )}
        <AuthView
          initialMode={authDeepLink.mode}
          initialEmail={authDeepLink.email}
          initialToken={authDeepLink.token}
          initialAccessCode={authDeepLink.accessCode}
          sessionError={getAuthToken() ? workspaceError : null}
          onRetrySession={handleAuthenticated}
          onAuthenticated={handleAuthenticated}
        />
      </>
    );
  }

  if (me.organisation_id === '__PLATFORM__') {
    return (
      <>
        <PlatformDeskView
          adminEmail={me.email}
          adminName={me.full_name}
          onLogout={handleLogout}
          onPreviewSignedFile={(signedPath, fileName) =>
            setPreviewTarget({ signedPath, fileName })
          }
        />
        <DocumentPreviewModal
          target={previewTarget}
          onClose={() => setPreviewTarget(null)}
        />
      </>
    );
  }

  if (!organisation || !onboarding || !wallet || !kyc || !closureStatus) {
    return (
      <div className="min-h-screen bg-[#09090D] flex items-center justify-center p-6">
        <NeoCard className="max-w-md w-full text-center space-y-4 py-10">
          <div className="w-10 h-10 rounded-full neo-icon-btn mx-auto flex items-center justify-center text-sky-300">
            <RefreshCw className={`w-4 h-4 ${workspaceError ? 'text-rose-300' : 'animate-spin'}`} />
          </div>
          <div className="font-display-syncopate text-xs text-white">15D Wings™</div>
          {workspaceError ? (
            <>
              <p className="text-xs text-rose-200">{workspaceError}</p>
              <div className="flex items-center justify-center gap-3 pt-2">
                <LiquidGlassButton
                  mode="blue"
                  size="sm"
                  onClick={() => void loadAllOperatorData(me || undefined)}
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Retry Workspace</span>
                </LiquidGlassButton>
                <LiquidGlassButton mode="violet" size="sm" onClick={() => void handleLogout()}>
                  <LogOut className="w-3.5 h-3.5" />
                  <span>Sign Out</span>
                </LiquidGlassButton>
              </div>
            </>
          ) : (
            <p className="text-xs text-[#9E9CB5]">Loading your operator workspace...</p>
          )}
        </NeoCard>
      </div>
    );
  }

  const displayCompanyName = getDisplayCompanyName(organisation.legal_name, organisation.trading_name);

  const navItems: Array<{ id: TabId; label: string; icon: React.ReactNode }> = [
    { id: 'overview', label: 'Overview', icon: <LayoutGrid className="w-4 h-4" /> },
    { id: 'communications', label: 'ICC Chat', icon: <MessageSquare className="w-4 h-4" /> },
    { id: 'company', label: 'My Company', icon: <Building2 className="w-4 h-4" /> },
    { id: 'compliance', label: 'Compliance', icon: <FileCheck2 className="w-4 h-4" /> },
    { id: 'fleet', label: 'Fleet', icon: <Plane className="w-4 h-4" /> },
    { id: 'empty-legs', label: 'Empty Legs', icon: <Plane className="w-4 h-4" /> },
    { id: 'missions', label: 'Missions', icon: <Briefcase className="w-4 h-4" /> },
    { id: 'finance', label: 'Finance', icon: <Landmark className="w-4 h-4" /> },
    { id: 'activity', label: 'Activity', icon: <Activity className="w-4 h-4" /> },
    { id: 'help', label: 'Help & Support', icon: <BookOpen className="w-4 h-4" /> },
  ];

  const tabTitles: Record<TabId, string> = {
    overview: 'Overview',
    company: 'My Company',
    compliance: 'Compliance & Documents',
    fleet: 'Fleet & Operating Bases',
    'empty-legs': 'Empty Leg Intelligence',
    missions: 'Missions',
    communications: 'ICC Communications',
    finance: 'Finance & Payments',
    activity: 'Activity & Updates',
    help: 'Help & Support',
  };

  return (
    <div className="min-h-screen bg-[#09090D] text-[#F8FAFC] flex flex-col lg:flex-row">
      {toast && (
        <div className="fixed bottom-5 right-5 z-50 max-w-sm w-full pointer-events-none">
          <div className="neo-card p-4 flex items-start gap-3 shadow-2xl">
            <span
              className={`px-2.5 py-1 liquid-glass-pill lg-mode-${toast.mode} text-[10px] shrink-0`}
            >
              ●
            </span>
            <div>
              <div className="text-xs font-medium text-white">{toast.title}</div>
              <div className="text-[11px] text-[#B4B2C8] mt-0.5">{toast.message}</div>
            </div>
          </div>
        </div>
      )}

      {workspaceError && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-40 w-[min(94vw,760px)] pointer-events-auto">
          <div className="neo-card border border-amber-400/20 bg-[#17150F]/95 px-4 py-3 flex items-start justify-between gap-4">
            <div className="min-w-0">
              <div className="text-[10px] font-semibold tracking-wide text-amber-200">PARTIAL WORKSPACE SYNC</div>
              <p className="text-[10px] leading-relaxed text-[#D0C8B4] mt-1">{workspaceError}</p>
            </div>
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void loadAllOperatorData(me || undefined)}
              className="shrink-0 rounded-lg border border-white/15 px-3 py-2 text-[10px] text-white hover:bg-white/10 disabled:opacity-50"
            >
              {refreshing ? 'Syncing…' : 'Retry'}
            </button>
          </div>
        </div>
      )}

      {/* Left Sidebar Rail — 7 Clear Navigation Areas */}
      <aside className="lg:w-64 shrink-0 border-b lg:border-b-0 lg:border-r border-white/10 bg-[#0B0C11] p-5 flex flex-col justify-between gap-6">
        <div className="space-y-6">
          <div className="flex items-center gap-2.5">
            <span className="w-4 h-1 rounded-full silver-beam-bar" />
            <span className="font-display-syncopate text-sm text-white whitespace-nowrap">
              15D WINGS™
            </span>
          </div>

          <nav className="flex lg:flex-col gap-1.5 overflow-x-auto pb-1 lg:pb-0">
            {navItems.map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-xs transition-all whitespace-nowrap shrink-0 ${
                    active
                      ? 'neo-card text-white font-normal'
                      : 'text-[#9E9CB5] hover:text-white hover:bg-white/5'
                  }`}
                >
                  <span className={active ? 'text-sky-300' : 'text-[#9E9CB5]'}>{item.icon}</span>
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        {/* Company Identity & Separate Administrator Profile */}
        <div className="hidden lg:block neo-inset rounded-2xl p-4 space-y-2 text-xs">
          <div className="text-[10px] uppercase tracking-wider text-[#9E9CB5]">
            Operator Workspace
          </div>
          <div className="text-white font-medium truncate">{displayCompanyName}</div>
          <div className="pt-2 border-t border-white/10 space-y-1">
            <div className="text-[11px] text-[#9E9CB5]">Signed in as</div>
            <div className="text-slate-200 truncate">{me.full_name}</div>
            <div className="text-[11px] text-[#B4B2C8] truncate font-mono-tabular">{me.email}</div>
            <div className="flex items-center justify-between gap-2 pt-0.5">
              <span className="text-[11px] text-sky-300 truncate">{humanizeRole(me.role)}</span>
              <button
                type="button"
                onClick={() => setActiveTab('company')}
                className="text-[10px] text-sky-300 hover:underline shrink-0"
              >
                Change email
              </button>
            </div>
          </div>
        </div>
      </aside>

      {/* Main OCC Viewport */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="px-6 py-4 border-b border-white/10 flex flex-wrap items-center justify-between gap-6 bg-[#09090D]/90 backdrop-blur-md sticky top-0 z-30">
          <h1 className="font-display-syncopate text-sm sm:text-base text-white whitespace-nowrap shrink-0">
            {tabTitles[activeTab]}
          </h1>

          <div className="hidden md:flex items-center gap-4 text-xs text-[#9E9CB5] whitespace-nowrap">
            <span className="text-white font-medium">{displayCompanyName}</span>
            <span>·</span>
            <AuthoritativeStateText status={onboarding.orm_eligibility_status} />
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {authConfig?.sandbox_enabled && (
              <LiquidGlassButton
                mode={statusToGlassMode(onboarding.organisation_standing)}
                onClick={() => setSwitcherOpen(true)}
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>Switch Workspace</span>
              </LiquidGlassButton>
            )}
            <LiquidGlassButton
              mode={authConfig?.sandbox_enabled ? 'violet' : statusToGlassMode(onboarding.organisation_standing)}
              onClick={handleLogout}
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Sign Out</span>
            </LiquidGlassButton>
          </div>
        </header>

        <MissionAlertCenter />

        {me.sle_required && (
          <div className="mx-6 mt-5 rounded-xl border border-amber-300/25 bg-[#17150F] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-[10px] font-semibold tracking-widest text-amber-200">COMPLIANCE ACTION REQUIRED</div>
              <p className="text-xs text-[#D0C8B4] mt-1">Your organisation must review and sign the current Operator Service Level Engagement before ORM eligibility can be confirmed.</p>
            </div>
            <button type="button" onClick={() => setActiveTab('compliance')} className="rounded-lg border border-amber-200/30 px-3 py-2 text-xs text-amber-100 hover:bg-amber-200/10">Review and sign SLE</button>
          </div>
        )}

        <main className="p-4 sm:p-6 lg:p-8 max-w-6xl w-full mx-auto flex-1">
          {me.academy_required && (
            <section className="mb-6 rounded-xl border border-amber-300/40 bg-amber-400/10 p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4" role="status" aria-live="polite">
              <div className="min-w-0">
                <div className="text-[10px] tracking-[0.16em] font-semibold text-amber-300">OPERATOR VERIFICATION REQUIRED</div>
                <div className="font-display-syncopate text-xs sm:text-sm text-white mt-2">COMPLETE YOUR OPERATOR ACADEMY ASSESSMENT</div>
                <p className="text-xs leading-5 text-[#C8C5D5] mt-2">This assessment is part of your organisation’s verification and OII standing. Your ORM eligibility remains pending until it is passed.</p>
              </div>
              <button type="button" onClick={() => setActiveTab('help')} className="shrink-0 rounded-lg bg-[#1877F2] text-white px-4 py-2.5 text-xs font-semibold hover:bg-blue-600">Complete assessment</button>
            </section>
          )}
          {activeTab === 'overview' && (
            <CommandDeckView
              me={me}
              organisation={organisation}
              onboarding={onboarding}
              missions={missions}
              wallet={wallet}
              notifications={notifications}
              telemetrySeries={telemetrySeries}
              refreshing={refreshing}
              onRefresh={() => loadAllOperatorData(me || undefined)}
              onNavigate={(tab) => setActiveTab(tab as TabId)}
              onMarkNotificationRead={(id) =>
                runAction(
                  () => occApi.markNotificationRead(id),
                  'Update Marked Read',
                  'Notification marked as read.',
                  'blue',
                )
              }
            />
          )}

          {activeTab === 'company' && (
            <CompanyView
              organisation={organisation}
              currentUserEmail={me.email}
              onboardingEmail={me.onboarding_email}
              passwordConfigured={me.password_configured}
              members={members}
              memberActions={memberActions}
              sessions={sessions}
              closureStatus={closureStatus}
              mfaEnabled={me.mfa_enabled}
              permissions={me.permissions}
              onUpdateOrganisation={async (patch) => {
                await runAction(
                  () => occApi.updateOrganisation(patch),
                  'Company Details Saved',
                  'Your company information has been updated.',
                  'blue',
                );
              }}
              onChangeLoginEmail={async (payload) => {
                await runAction(
                  () => occApi.changeEmail(payload),
                  'Confirmation Sent',
                  `A confirmation code has been sent to ${payload.new_email.trim().toLowerCase()}. Your current sign-in email remains active until you confirm.`,
                  'blue',
                );
              }}
              onConfirmLoginEmailChange={async (token) => {
                try {
                  const result = await occApi.confirmEmailChange(token);
                  setAuthToken(null);
                  setMe(null);
                  showToast('Email Updated', `Sign-in email changed to ${result.email}. Please sign in again.`, 'emerald');
                } catch (err) {
                  showToast('Email Confirmation Failed', err instanceof Error ? err.message : 'The confirmation code could not be verified.', 'crimson');
                  throw err;
                }
              }}
              onSetPassword={async (payload) => {
                await runAction(
                  () => occApi.setPassword(payload),
                  'Password Updated',
                  'Your permanent sign-in password has been saved.',
                  'emerald',
                );
              }}
              onInviteMember={async (payload) => {
                await runAction(
                  () => occApi.inviteMember(payload),
                  'Team Member Invited',
                  'Your colleague has been added to this workspace.',
                  'blue',
                );
              }}
              onUpdateMember={async (id, payload) => {
                await runAction(
                  () => occApi.updateMember(id, payload),
                  'Team Access Updated',
                  payload.status === 'REVOKED'
                    ? 'Team member access has been removed.'
                    : 'Team member role has been updated.',
                  payload.status === 'REVOKED' ? 'crimson' : 'blue',
                );
              }}
              onBeginMfaEnrollment={() => occApi.beginMfaEnrollment()}
              onConfirmMfaEnrollment={async (code) => {
                const res = await occApi.confirmMfaEnrollment(code);
                await loadAllOperatorData(me || undefined);
                showToast('Authenticator Enabled', 'Two-step sign-in is now active for this account.', 'emerald');
                return res;
              }}
              onDisableMfa={async (code) => {
                await occApi.disableMfa(code);
                setAuthToken(null);
                setMe(null);
                setAuthDeepLink({ mode: 'login', email: me.email });
                showToast('Two-Step Sign-In Disabled', 'Authenticator protection has been removed. Sign in again to continue.', 'amber');
              }}
              onRevokeSession={async (sid) => {
                await runAction(
                  () => occApi.revokeSession(sid),
                  'Device Signed Out',
                  'That browser session has been signed out.',
                  'amber',
                );
              }}
              onRequestClosure={async (payload) => {
                await runAction(
                  () => occApi.requestClosure(payload),
                  'Closure Request Received',
                  'We are checking your open missions and payments before closing.',
                  'amber',
                );
              }}
              onOpenOnboarding={() => setOnboardingOpen(true)}
            />
          )}

          {activeTab === 'compliance' && (
            <ComplianceView
              organisationName={organisation.legal_name || organisation.trading_name}
              signerName={me.full_name}
              signerEmail={me.email}
              onSleAccepted={() => {
                setMe((previous) => previous ? { ...previous, sle_required: false } : previous);
                showToast('SLE Signed', 'The signed Operator SLE has been recorded against your operator identity.', 'emerald');
              }}
              onboarding={onboarding}
              requirements={requirements}
              documents={documents}
              expirations={expirations}
              permissions={me.permissions}
              onUploadOperatorDocumentFile={(formData) =>
                runDocumentUploadAction(
                  () => occApi.uploadOperatorDocument(formData),
                  'Document Checked',
                )
              }
              onReplaceDocumentFile={(id, formData) =>
                runDocumentUploadAction(
                  () => occApi.replaceDocumentWithFile(id, formData),
                  'Replacement Checked',
                )
              }
              onPreviewSignedFile={(signedPath, fileName) =>
                setPreviewTarget({ signedPath, fileName })
              }
              onSimulateDeskWebhook={async (eventType, resourceId) => {
                await runAction(
                  () => occApi.simulateWebhook({ event_type: eventType, resource_id: resourceId }),
                  'Document Approved',
                  'Your documentation has been accepted.',
                  'emerald',
                );
              }}
            />
          )}

          {activeTab === 'fleet' && (
            <FleetView
              onboarding={onboarding}
              bases={bases}
              fleet={fleet}
              fleetDocuments={documents.filter((d) => d.data.scope === 'fleet')}
              personnel={personnel}
              permissions={me.permissions}
              onSubmitBase={async (payload) => {
                await runAction(
                  () => occApi.submitBase(payload),
                  'Operating Base Submitted',
                  'Your operating base has been submitted for verification.',
                  'blue',
                );
              }}
              onSearchAircraftModels={searchAircraftModels}
              onRegisterAircraft={async (payload) => {
                const result = await runAction(
                  () => occApi.registerAircraft(payload),
                  'Aircraft Added',
                  'Your aircraft has been added and awaits document & maintenance clearance.',
                  'amber',
                );
                if (!result) {
                  throw new Error('Aircraft registration was not completed. Review the error notice and try again.');
                }
              }}
              onSubmitMaintenance={async (acId, payload) => {
                await runAction(
                  () => occApi.submitMaintenanceRelease(acId, payload),
                  'Maintenance Update Submitted',
                  'Your aircraft maintenance update is being reviewed.',
                  'blue',
                );
              }}
              onUploadAircraftDocFile={(acId, formData) =>
                runDocumentUploadAction(
                  () => occApi.uploadAircraftDocument(acId, formData),
                  'Aircraft Document Checked',
                )
              }
              onUploadMaintenanceFile={(acId, formData) =>
                runDocumentUploadAction(
                  () => occApi.uploadMaintenanceDocument(acId, formData),
                  'Maintenance Release Checked',
                )
              }
              onRegisterPersonnel={async (payload) => {
                await runAction(
                  () => occApi.registerPersonnel(payload),
                  'Crew Member Added',
                  'Crew details submitted for verification.',
                  'blue',
                );
              }}
              onUploadCrewDocFile={(persId, formData) =>
                runDocumentUploadAction(
                  () => occApi.uploadCrewDocument(persId, formData),
                  'Crew Credential Checked',
                )
              }
              onPreviewSignedFile={(signedPath, fileName) =>
                setPreviewTarget({ signedPath, fileName })
              }
              onSimulateDeskWebhook={async (eventType, resourceId) => {
                await runAction(
                  () => occApi.simulateWebhook({ event_type: eventType, resource_id: resourceId }),
                  'Approval Confirmed',
                  'Your record has been updated.',
                  'emerald',
                );
              }}
            />
          )}

          {activeTab === 'empty-legs' && me && onboarding && (
            <EmptyLegsView me={me} onboarding={onboarding} />
          )}

          {activeTab === 'missions' && (
            <MissionsPivotView
              missions={missions}
              fleet={fleet}
              missionPayouts={missionPayouts}
              onSubmitQuote={async (offerId, payload) => {
                await runAction(
                  () => occApi.submitQuote(offerId, payload),
                  'Quotation Sent',
                  'Your quotation has been received. You can confirm the mission separately.',
                  'blue',
                );
              }}
              onAcknowledgeEngagement={async (engagementId, payload) => {
                await runAction(
                  () => occApi.acknowledgeEngagement(engagementId, payload),
                  'Engagement Confirmed',
                  'You have been assigned this mission. Review your next steps below.',
                  'emerald',
                );
              }}
              onDeclineEngagement={async (engagementId, payload) => {
                await runAction(
                  () => occApi.declineEngagement(engagementId, payload),
                  'Offer Declined',
                  'Your response has been received.',
                  'crimson',
                );
              }}
              onUploadMissionEvidenceFile={(missionRef, formData) =>
                runDocumentUploadAction(
                  () => occApi.uploadMissionEvidenceFile(missionRef, formData),
                  'Mission Document Checked',
                )
              }
              onPreviewSignedFile={(signedPath, fileName) =>
                setPreviewTarget({ signedPath, fileName })
              }
              onSimulateDeskWebhook={async (eventType, resourceId) => {
                await runAction(
                  () => occApi.simulateWebhook({ event_type: eventType, resource_id: resourceId }),
                  'Mission Document Approved',
                  'Your mission document has been accepted.',
                  'emerald',
                );
              }}
              onSendHeartbeat={async (missionRef, payload) => {
                await runAction(
                  () => occApi.sendHeartbeat(missionRef, payload),
                  'Mission Update Saved',
                  'Your mission readiness status has been updated.',
                  'emerald',
                );
              }}
              onReportIncident={async (missionRef, payload) => {
                await runAction(
                  () => occApi.reportIncident(missionRef, payload),
                  'Issue Reported',
                  'Our operations team has received your update.',
                  'amber',
                );
              }}
              onRespondRecovery={async (missionRef, payload) => {
                await runAction(
                  () => occApi.respondRecovery(missionRef, payload),
                  'Confirmation Received',
                  payload.response === 'RECOVERED'
                    ? 'Your confirmation is under review.'
                    : 'Your update has been received.',
                  'amber',
                );
              }}
              onSimulatePivotWebhook={async (missionId, recoveryState) => {
                await runAction(
                  () =>
                    occApi.simulateWebhook({
                      event_type: 'PIVOT_CONTINUITY_NOTICE',
                      resource_id: missionId,
                      recovery_state: recoveryState,
                    }),
                  'Mission Details Updated',
                  'Please review and confirm your readiness on this mission.',
                  'amber',
                );
              }}
              onNavigateFinance={() => setActiveTab('finance')}
            />
          )}

          {activeTab === 'finance' && (
            <FinancialsOficView
              kyc={kyc}
              products={products}
              accounts={accounts}
              destinations={destinations}
              wallet={wallet}
              missionPayouts={missionPayouts}
              withdrawals={withdrawals}
              ledger={ledger}
              permissions={me.permissions}
              onAddKycParty={async (appId, payload) => {
                await runAction(
                  () => occApi.addKycParty(appId, payload),
                  'Company Person Added',
                  'Ownership details saved to your verification.',
                  'blue',
                );
              }}
              onSubmitKycEvidence={async (appId, ev) => {
                await runAction(
                  () => occApi.submitKycEvidence(appId, ev),
                  'Document Attached',
                  'Your supporting document has been added.',
                  'blue',
                );
              }}
              onSubmitKycToProvider={async (appId, payload) => {
                await runAction(
                  () => occApi.submitKycToProvider(appId, payload),
                  'Verification Submitted',
                  'Your company information has been submitted for verification.',
                  'blue',
                );
              }}
              onRefreshCompliance={async () => {
                await runAction(
                  () => occApi.refreshFinancialCompliance(),
                  'Verification Update Requested',
                  'Your financial verification is being reviewed.',
                  'blue',
                );
              }}
              onApplyDva={async (payload) => {
                await runAction(
                  () => occApi.applyDvaAccount(payload),
                  'Application Submitted',
                  'Your account application is being processed.',
                  'blue',
                );
              }}
              onRegisterDestination={async (payload) => {
                await runAction(
                  () => occApi.registerDestination(payload),
                  'Bank Account Saved',
                  'Verify your bank account before requesting withdrawals.',
                  'amber',
                );
              }}
              onVerifyDestination={async (id) => {
                await runAction(
                  () => occApi.verifyDestination(id),
                  'Verification Started',
                  'We are verifying your bank account details.',
                  'blue',
                );
              }}
              onRequestWithdrawal={async (payload) => {
                await runAction(
                  () => occApi.requestWithdrawal(payload),
                  'Withdrawal Request Received',
                  'Your withdrawal is being processed.',
                  'blue',
                );
              }}
              onCancelWithdrawal={async (id) => {
                await runAction(
                  () => occApi.cancelWithdrawal(id),
                  'Withdrawal Cancelled',
                  'Your available balance has been restored.',
                  'amber',
                );
              }}
              onSimulateWebhook={async (eventType, resourceId) => {
                await runAction(
                  () => occApi.simulateWebhook({ event_type: eventType, resource_id: resourceId }),
                  'Update Confirmed',
                  eventType.includes('TIMEOUT')
                    ? 'We are checking the payment status with our payment partner.'
                    : 'Your financial status has been updated.',
                  eventType.includes('TIMEOUT') ? 'amber' : 'emerald',
                );
              }}
            />
          )}

          {activeTab === 'communications' && (
            <CommsView token={getAuthToken() || ''} ormIdentity={me.orm_operator_code || ''} />
          )}

          {activeTab === 'help' && (
            <HelpSupportView
              academyRequired={Boolean(me.academy_required)}
              onAcademyCompleted={(score) => {
                setMe((previous) => previous ? {
                  ...previous,
                  academy_required: false,
                  academy_status: 'PASSED',
                  academic_score: score,
                  academy_completed_at: new Date().toISOString(),
                } : previous);
                showToast('Academy Verification Complete', 'Your passing result has been recorded against the operator identity.', 'emerald');
              }}
            />
          )}

          {activeTab === 'activity' && (
            <ActivityView
              notifications={notifications}
              auditEvents={auditEvents}
              onMarkNotificationRead={(id) =>
                runAction(
                  () => occApi.markNotificationRead(id),
                  'Update Marked Read',
                  'Notification marked as read.',
                  'blue',
                )
              }
            />
          )}
        </main>
      </div>

      {authConfig?.sandbox_enabled && (
        <TenantSwitcherModal
          open={switcherOpen}
          personas={personas}
          activeUserId={me.user_id}
          onSelectPersona={async (userId) => {
            await occApi.switchSandboxPersona(userId);
            await loadAllOperatorData(me || undefined);
            showToast(
              'Workspace Switched',
              'You are now viewing this operator workspace.',
              'blue',
            );
          }}
          onOpenOnboarding={() => setOnboardingOpen(true)}
          onClose={() => setSwitcherOpen(false)}
        />
      )}

      <OnboardingWelcomeModal
        open={onboardingOpen}
        onClose={() => setOnboardingOpen(false)}
        onCompleted={async () => {
          if (authConfig?.sandbox_enabled) {
            const personaRes = await occApi.getSandboxPersonas();
            setPersonas(personaRes.personas);
          }
          await loadAllOperatorData(me || undefined);
          setActiveTab('overview');
        }}
      />

      <DocumentPreviewModal
        target={previewTarget}
        onClose={() => setPreviewTarget(null)}
      />
    </div>
  );
}
