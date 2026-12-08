import React from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Bell,
  Briefcase,
  CheckCircle2,
  Clock,
  Plane,
  ShieldAlert,
  Wallet,
} from 'lucide-react';
import { LiquidGlassButton } from '../components/LiquidGlassButton';
import {
  AuthoritativeStateText,
  NeoCard,
  NeoInset,
  ReadinessRotaryGauge,
} from '../components/NeumorphicPrimitives';
import {
  friendlyBackendMessage,
  getDisplayCompanyName,
  getFirstName,
  getGreeting,
  humanizeRole,
  humanizeStatus,
} from '../lib/plainLanguage';
import type {
  MeResponse,
  MissionEngagement,
  OnboardingReadiness,
  OperatorNotification,
  OrganisationProfile,
  ResourceControls,
  WalletBalances,
} from '../types/occ';

interface CommandDeckViewProps {
  me: MeResponse;
  organisation: OrganisationProfile;
  onboarding: OnboardingReadiness;
  missions: Array<ResourceControls<MissionEngagement>>;
  wallet: WalletBalances;
  notifications: OperatorNotification[];
  telemetrySeries: number[];
  refreshing: boolean;
  onRefresh: () => void;
  onNavigate: (tab: string) => void;
  onMarkNotificationRead: (id: string) => void;
}

export const CommandDeckView: React.FC<CommandDeckViewProps> = ({
  me,
  organisation,
  onboarding,
  missions,
  wallet,
  notifications,
  telemetrySeries,
  refreshing,
  onRefresh,
  onNavigate,
  onMarkNotificationRead,
}) => {
  const companyName = getDisplayCompanyName(organisation.legal_name, organisation.trading_name);
  const firstName = getFirstName(me.full_name);
  const greeting = getGreeting();

  const activeOpportunities = missions.filter((m) =>
    ['OPEN', 'QUOTED', 'AWAITING_OPERATOR_RESPONSE'].includes(m.status),
  ).length;
  const activeEngagements = missions.filter((m) => m.status === 'ACCEPTED').length;
  const unreadCount = notifications.filter((n) => !n.read).length;

  const next = onboarding.next_step;
  const nextMode =
    next.severity === 'ready'
      ? 'emerald'
      : next.severity === 'processing'
      ? 'blue'
      : next.severity === 'restricted'
      ? 'crimson'
      : 'amber';

  const statusHuman = humanizeStatus(onboarding.orm_eligibility_status);

  const readinessItems = [
    {
      label: 'Company verification',
      status: onboarding.sections.corporate_profile,
    },
    {
      label: 'Aviation documents',
      status: onboarding.sections.documents,
    },
    {
      label: 'Aircraft readiness',
      status:
        onboarding.sections.fleet === 'VERIFIED' && onboarding.sections.maintenance === 'READY'
          ? 'COMPLETE'
          : 'PENDING',
    },
    {
      label: 'Financial verification',
      status: onboarding.sections.compliance,
    },
  ];

  return (
    <div className="space-y-6">
      {/* 1. Prominent Operator Greeting & Company Identity */}
      <NeoCard className="flex flex-col lg:flex-row lg:items-center justify-between gap-6">
        <div className="space-y-1.5">
          <div className="text-[11px] uppercase tracking-[0.2em] text-[#9E9CB5]">
            {greeting} · Operator Workspace
          </div>
          <h2 className="font-display-syncopate text-lg sm:text-xl text-white">
            Welcome back, {firstName}
          </h2>
          <div className="text-base text-sky-300 font-medium">{companyName}</div>
          <div className="text-xs text-[#9E9CB5] flex flex-wrap items-center gap-2 pt-1">
            <span>Account administrator: {me.full_name}</span>
            <span>·</span>
            <span>{humanizeRole(me.role)}</span>
            <span>·</span>
            <AuthoritativeStateText status={onboarding.organisation_standing} />
          </div>
          {((organisation.operating_regions && organisation.operating_regions.length > 0) ||
            organisation.operating_jurisdictions.length > 0) && (
            <div className="text-[11px] text-[#B4B2C8] pt-0.5">
              Operating region:{' '}
              {organisation.operating_regions && organisation.operating_regions.length > 0
                ? `${organisation.operating_regions
                    .slice(0, 3)
                    .map((r) => `${r.icao_code} — ${r.airport_name}`)
                    .join(' · ')}${
                    organisation.operating_regions.length > 3
                      ? ` (+${organisation.operating_regions.length - 3} more)`
                      : ''
                  }`
                : organisation.operating_jurisdictions.slice(0, 3).join(' · ')}
            </div>
          )}
        </div>

        {/* 2. Current Operator Status (Controlled Glow + Text) */}
        <NeoInset className="lg:min-w-[320px] space-y-2">
          <div className="text-[11px] uppercase tracking-widest text-[#9E9CB5]">
            Current Operator Status
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="text-base font-medium text-white">
              {onboarding.orm_eligible ? 'Operationally eligible' : 'Not yet ready for missions'}
            </span>
            <AuthoritativeStateText status={onboarding.orm_eligibility_status} />
          </div>
          <p className="text-xs text-[#B4B2C8]">{onboarding.orm_eligibility_note}</p>
        </NeoInset>
      </NeoCard>

      {me.password_configured === false && (
        <NeoInset className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border border-sky-400/30">
          <div className="space-y-1">
            <div className="text-xs font-medium text-white">
              Signed in with onboarding access code ({me.email})
            </div>
            <p className="text-xs text-[#B4B2C8]">
              Update your sign-in email address if needed and set a permanent password in My Company.
            </p>
          </div>
          <LiquidGlassButton mode="blue" size="xs" onClick={() => onNavigate('company')}>
            <span>Change Email &amp; Set Password</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </LiquidGlassButton>
        </NeoInset>
      )}

      {/* 3. Your Next Step (Single Authoritative Action) + Readiness Summary */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        <div className="lg:col-span-7 flex flex-col gap-6">
          <NeoCard className="flex-1 flex flex-col justify-between space-y-5">
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <div className="w-10 h-10 rounded-full neo-icon-btn flex items-center justify-center text-sky-300 shrink-0">
                    {next.severity === 'ready' ? (
                      <CheckCircle2 className="w-5 h-5 text-emerald-300" />
                    ) : next.severity === 'processing' ? (
                      <Clock className="w-5 h-5 text-sky-300" />
                    ) : next.severity === 'restricted' ? (
                      <ShieldAlert className="w-5 h-5 text-red-300" />
                    ) : (
                      <AlertTriangle className="w-5 h-5 text-amber-300" />
                    )}
                  </div>
                  <div>
                    <div className="text-[11px] uppercase tracking-widest text-[#9E9CB5]">
                      Your next step
                    </div>
                    <h3 className="font-display-syncopate text-sm sm:text-base text-white">
                      {next.title}
                    </h3>
                  </div>
                </div>
                <AuthoritativeStateText
                  status={
                    next.severity === 'ready'
                      ? 'COMPLETE'
                      : next.severity === 'processing'
                      ? 'PROCESSING'
                      : next.severity === 'restricted'
                      ? 'RESTRICTED'
                      : 'ACTION_REQUIRED'
                  }
                />
              </div>

              <NeoInset className="space-y-2.5 text-xs">
                <div>
                  <span className="text-[#9E9CB5]">What happened: </span>
                  <span className="text-white">{next.what_happened}</span>
                </div>
                <div>
                  <span className="text-[#9E9CB5]">What it means: </span>
                  <span className="text-[#CBD5E1]">{next.what_it_means}</span>
                </div>
                <div>
                  <span className="text-[#9E9CB5]">What to do next: </span>
                  <span className="text-sky-300">{next.what_to_do_next}</span>
                </div>
              </NeoInset>

              {/* 4 Clean Readiness Checklist Items */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {readinessItems.map((item) => (
                  <NeoInset key={item.label} className="flex items-center justify-between gap-2 py-3">
                    <span className="text-xs text-slate-200">{item.label}</span>
                    <AuthoritativeStateText status={item.status} />
                  </NeoInset>
                ))}
              </div>
            </div>

            <div className="pt-2 flex flex-wrap items-center justify-between gap-4">
              <span className="text-[11px] text-[#9E9CB5]">
                {statusHuman.label} · Guided directly by your live account status
              </span>
              <LiquidGlassButton mode={nextMode} size="md" onClick={() => onNavigate(next.target_tab)}>
                <span>{next.action_label}</span>
                <ArrowRight className="w-4 h-4" />
              </LiquidGlassButton>
            </div>
          </NeoCard>

          {/* Key Supporting Counts */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <NeoCard className="p-5 space-y-1.5">
              <div className="flex items-center justify-between text-[#9E9CB5] text-xs">
                <span>Registered aircraft</span>
                <Plane className="w-4 h-4 text-sky-300" />
              </div>
              <div className="font-mono-tabular text-2xl text-white">
                {String(onboarding.total_aircraft_count).padStart(2, '0')}
              </div>
              <div className="text-[11px] text-[#B4B2C8]">
                {onboarding.ready_aircraft_count} cleared for service
              </div>
            </NeoCard>

            <NeoCard className="p-5 space-y-1.5">
              <div className="flex items-center justify-between text-[#9E9CB5] text-xs">
                <span>Active engagements</span>
                <Briefcase className="w-4 h-4 text-emerald-300" />
              </div>
              <div className="font-mono-tabular text-2xl text-white">
                {String(activeEngagements).padStart(2, '0')}
              </div>
              <div className="text-[11px] text-[#B4B2C8]">
                {activeOpportunities} open {activeOpportunities === 1 ? 'opportunity' : 'opportunities'}
              </div>
            </NeoCard>

            <NeoCard className="p-5 space-y-1.5">
              <div className="flex items-center justify-between text-[#9E9CB5] text-xs">
                <span>Available balance</span>
                <Wallet className="w-4 h-4 text-emerald-300" />
              </div>
              <div className="font-mono-tabular text-2xl text-emerald-300">
                ${Number(wallet.available_balance).toLocaleString()}
              </div>
              <div className="text-[11px] text-[#B4B2C8]">
                {wallet.currency} ready for withdrawal
              </div>
            </NeoCard>
          </div>
        </div>

        <div className="lg:col-span-5 flex flex-col">
          <ReadinessRotaryGauge
            percentage={onboarding.readiness_percentage}
            standing={onboarding.organisation_standing}
            aviationStatus={onboarding.aviation_compliance_status}
            ormEligibility={onboarding.orm_eligibility_status}
            financialStatus={onboarding.financial_readiness_status}
            readyAircraftCount={onboarding.ready_aircraft_count}
            totalAircraftCount={onboarding.total_aircraft_count}
            telemetrySeries={telemetrySeries}
            onRefresh={onRefresh}
            refreshing={refreshing}
          />
        </div>
      </div>

      {/* 4. Recent Activity Feed (Concise) */}
      <NeoCard className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <Bell className="w-4 h-4 text-sky-300" />
            <div>
              <h3 className="font-display-syncopate text-xs text-white">Recent Activity</h3>
              <p className="text-[11px] text-[#9E9CB5]">
                Latest company, mission, and payment updates ({unreadCount} unread)
              </p>
            </div>
          </div>
          <LiquidGlassButton mode="blue" size="xs" onClick={() => onNavigate('activity')}>
            <span>View all updates</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </LiquidGlassButton>
        </div>

        {notifications.length === 0 ? (
          <NeoInset className="text-xs text-[#9E9CB5]">
            No recent updates for your workspace yet.
          </NeoInset>
        ) : (
          <div className="space-y-2.5">
            {notifications.slice(0, 3).map((n) => (
              <NeoInset
                key={n.id}
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="space-y-0.5">
                  <div className="text-xs font-medium text-white">
                    {friendlyBackendMessage(n.title)}
                  </div>
                  <p className="text-xs text-[#B4B2C8]">{friendlyBackendMessage(n.summary)}</p>
                  <div className="text-[11px] text-[#9E9CB5]">
                    {new Date(n.created_at).toLocaleDateString()}
                  </div>
                </div>
                {!n.read && (
                  <LiquidGlassButton
                    mode="blue"
                    size="xs"
                    onClick={() => onMarkNotificationRead(n.id)}
                  >
                    Mark as read
                  </LiquidGlassButton>
                )}
              </NeoInset>
            ))}
          </div>
        )}
      </NeoCard>
    </div>
  );
};
