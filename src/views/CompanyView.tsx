import React, { useEffect, useState } from 'react';
import { Building, Eye, EyeOff, Globe2, KeyRound, Lock, Mail, Plus, ShieldAlert, Trash2, UserPlus, Users } from 'lucide-react';
import { AirportSearchInput } from '../components/AirportSearchInput';
import { LiquidGlassButton } from '../components/LiquidGlassButton';
import {
  AuthoritativeStateText,
  NeoCard,
  NeoInset,
} from '../components/NeumorphicPrimitives';
import {
  getDisplayCompanyName,
  humanizeRole,
} from '../lib/plainLanguage';
import type {
  ActiveSessionRecord,
  AirportLookupItem,
  ClosureStatusInfo,
  MemberItem,
  OperatingRegionAirport,
  OperatorRole,
  OrganisationProfile,
} from '../types/occ';

interface CompanyViewProps {
  organisation: OrganisationProfile;
  currentUserEmail: string;
  onboardingEmail?: string | null;
  passwordConfigured?: boolean;
  members: MemberItem[];
  memberActions: string[];
  sessions: ActiveSessionRecord[];
  closureStatus: ClosureStatusInfo;
  mfaEnabled: boolean;
  permissions: string[];
  onUpdateOrganisation: (patch: Partial<OrganisationProfile>) => Promise<void>;
  onChangeLoginEmail: (payload: {
    new_email: string;
    current_password?: string;
    update_business_email: boolean;
  }) => Promise<void>;
  onConfirmLoginEmailChange: (token: string) => Promise<void>;
  onSetPassword: (payload: { current_password?: string; new_password: string }) => Promise<void>;
  onInviteMember: (payload: { email: string; full_name: string; role: string }) => Promise<void>;
  onUpdateMember: (id: string, payload: { role?: string; status?: string }) => Promise<void>;
  onBeginMfaEnrollment: () => Promise<{ secret: string; otpauth_uri: string }>;
  onConfirmMfaEnrollment: (code: string) => Promise<{ enabled: boolean; recovery_codes: string[] }>;
  onDisableMfa: (code: string) => Promise<void>;
  onRevokeSession: (sid: string) => Promise<void>;
  onRequestClosure: (payload: { reason: string; requested_effective_date: string }) => Promise<void>;
  onOpenOnboarding: () => void;
}

const ROLES: OperatorRole[] = [
  'ORG_OWNER',
  'ADMIN',
  'OPS_MANAGER',
  'COMPLIANCE_OFFICER',
  'FINANCE_OFFICER',
  'READ_ONLY',
];

function deriveOperatingRegions(org: OrganisationProfile): OperatingRegionAirport[] {
  if (Array.isArray(org.operating_regions) && org.operating_regions.length > 0) {
    return org.operating_regions.map((r) => ({
      icao_code: String(r.icao_code || '').trim().toUpperCase(),
      iata_code: r.iata_code ? String(r.iata_code).trim().toUpperCase() : null,
      airport_name: String(r.airport_name || '').trim(),
      city: r.city || null,
      country: r.country || null,
    }));
  }
  if (Array.isArray(org.operating_jurisdictions) && org.operating_jurisdictions.length > 0) {
    return org.operating_jurisdictions
      .map((raw) => String(raw || '').trim())
      .filter(Boolean)
      .map((entry) => {
        const split = entry.split(/\s+[—-]\s+/);
        if (split.length >= 2) {
          return {
            icao_code: split[0].trim().toUpperCase(),
            airport_name: split.slice(1).join(' — ').trim(),
          };
        }
        return {
          icao_code: entry.toUpperCase(),
          airport_name: entry,
        };
      });
  }
  return [];
}

export const CompanyView: React.FC<CompanyViewProps> = ({
  organisation,
  currentUserEmail,
  onboardingEmail,
  passwordConfigured = true,
  members,
  memberActions,
  sessions,
  closureStatus,
  mfaEnabled,
  permissions,
  onUpdateOrganisation,
  onChangeLoginEmail,
  onConfirmLoginEmailChange,
  onSetPassword,
  onInviteMember,
  onUpdateMember,
  onBeginMfaEnrollment,
  onConfirmMfaEnrollment,
  onDisableMfa,
  onRevokeSession,
  onRequestClosure,
  onOpenOnboarding,
}) => {
  const [tradingName, setTradingName] = useState(organisation.trading_name);
  const [country, setCountry] = useState(organisation.incorporation_country);
  const [regAddress, setRegAddress] = useState(organisation.registered_address);
  const [opsAddress, setOpsAddress] = useState(organisation.operational_address);
  const [businessEmail, setBusinessEmail] = useState(organisation.business_email);
  const [businessPhone, setBusinessPhone] = useState(organisation.business_phone);
  const [aocNumber, setAocNumber] = useState(organisation.aoc_number);
  const [operatingRegions, setOperatingRegions] = useState<OperatingRegionAirport[]>(() =>
    deriveOperatingRegions(organisation),
  );
  const [showManualRegion, setShowManualRegion] = useState(false);
  const [manualRegionIcao, setManualRegionIcao] = useState('');
  const [manualRegionName, setManualRegionName] = useState('');
  const [manualRegionCountry, setManualRegionCountry] = useState('');

  useEffect(() => {
    setTradingName(organisation.trading_name);
    setCountry(organisation.incorporation_country);
    setRegAddress(organisation.registered_address);
    setOpsAddress(organisation.operational_address);
    setBusinessEmail(organisation.business_email);
    setBusinessPhone(organisation.business_phone);
    setAocNumber(organisation.aoc_number);
    setOperatingRegions(deriveOperatingRegions(organisation));
  }, [organisation]);

  const [newLoginEmail, setNewLoginEmail] = useState('');
  const [emailConfirmPassword, setEmailConfirmPassword] = useState('');
  const [syncBusinessEmail, setSyncBusinessEmail] = useState(true);
  const [emailChangePending, setEmailChangePending] = useState(false);
  const [emailChangeToken, setEmailChangeToken] = useState('');
  const [pendingEmailValue, setPendingEmailValue] = useState('');
  const [pendingBusinessEmailSync, setPendingBusinessEmailSync] = useState(false);
  const [currentPwd, setCurrentPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [showEmailConfirmPwd, setShowEmailConfirmPwd] = useState(false);
  const [showCurrentPwd, setShowCurrentPwd] = useState(false);
  const [showNewPwd, setShowNewPwd] = useState(false);
  const [showConfirmPwd, setShowConfirmPwd] = useState(false);
  const [mfaPanelMode, setMfaPanelMode] = useState<'closed' | 'enroll' | 'disable' | 'recovery'>('closed');
  const [mfaEnrollSecret, setMfaEnrollSecret] = useState('');
  const [mfaConfirmCode, setMfaConfirmCode] = useState('');
  const [mfaDisableCode, setMfaDisableCode] = useState('');
  const [mfaRecoveryCodes, setMfaRecoveryCodes] = useState<string[]>([]);
  const [mfaBusy, setMfaBusy] = useState(false);
  const [securityError, setSecurityError] = useState<string | null>(null);

  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteName, setInviteName] = useState('');
  const [inviteRole, setInviteRole] = useState<OperatorRole>('OPS_MANAGER');

  const [closureReason, setClosureReason] = useState('Closing operator workspace');
  const [closureDate, setClosureDate] = useState('2026-12-31');

  const canEditOrg = permissions.includes('EDIT_ORGANISATION');
  const canManageMembers = memberActions.includes('INVITE_MEMBER');
  const canCloseAccount = permissions.includes('REQUEST_CLOSURE');

  const displayName = getDisplayCompanyName(organisation.legal_name, organisation.trading_name);
  const savedRegions = deriveOperatingRegions(organisation);
  const regionsDirty =
    JSON.stringify(operatingRegions.map((r) => `${r.icao_code}:${r.airport_name}`)) !==
    JSON.stringify(savedRegions.map((r) => `${r.icao_code}:${r.airport_name}`));

  const handleAddLookupAirport = (airport: AirportLookupItem) => {
    const icao = airport.icao_code.trim().toUpperCase();
    if (!icao || operatingRegions.some((r) => r.icao_code === icao)) return;
    setOperatingRegions((prev) => [
      ...prev,
      {
        icao_code: icao,
        iata_code: airport.iata_code,
        airport_name: airport.name,
        city: airport.city,
        country: airport.country,
      },
    ]);
  };

  const handleAddManualRegion = () => {
    const icao = manualRegionIcao.trim().toUpperCase();
    const name = manualRegionName.trim();
    if (icao.length < 3 || !name) return;
    if (operatingRegions.some((r) => r.icao_code === icao)) return;
    setOperatingRegions((prev) => [
      ...prev,
      {
        icao_code: icao,
        airport_name: name,
        country: manualRegionCountry.trim().toUpperCase() || null,
      },
    ]);
    setManualRegionIcao('');
    setManualRegionName('');
    setManualRegionCountry('');
    setShowManualRegion(false);
  };

  return (
    <div className="space-y-6">
      {/* Stage 3: Tell us about your company */}
      <NeoCard className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="text-[11px] text-[#9E9CB5] uppercase tracking-widest">
              Operator Workspace · Company Profile
            </div>
            <h2 className="font-display-syncopate text-sm sm:text-base text-white mt-1 flex items-center gap-2">
              <Building className="w-4 h-4 text-sky-300" />
              <span>Tell us about your company.</span>
            </h2>
            <p className="text-xs text-[#B4B2C8] mt-1">
              Your registered company name ({displayName}) represents your organisation across 15D Wings™.
            </p>
          </div>
          <AuthoritativeStateText label="Account" status={organisation.standing} />
        </div>

        <NeoInset className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
          <div>
            <div className="text-[#9E9CB5]">Registered company name</div>
            <div className="text-white font-medium mt-0.5">{displayName}</div>
          </div>
          <div>
            <div className="text-[#9E9CB5]">Registration number</div>
            <div className="font-mono-tabular text-white mt-0.5">
              {organisation.registration_number}
            </div>
          </div>
          <div>
            <div className="text-[#9E9CB5]">Authorised representatives</div>
            <div className="text-white mt-0.5">
              {organisation.authorised_representatives.join(', ') || 'Pending'}
            </div>
          </div>
          <div className="md:col-span-3 pt-3 border-t border-white/10">
            <div className="text-[#9E9CB5]">Region of operation (Airports)</div>
            <div className="text-white mt-1">
              {savedRegions.length > 0
                ? savedRegions.map((r) => `${r.icao_code} — ${r.airport_name}`).join(' · ')
                : 'Not yet configured'}
            </div>
          </div>
        </NeoInset>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
          <div>
            <label className="block text-[11px] text-[#9E9CB5] mb-1">Trading name</label>
            <input
              value={tradingName}
              onChange={(e) => setTradingName(e.target.value)}
              disabled={!canEditOrg}
              className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white disabled:opacity-50"
            />
          </div>
          <div>
            <label className="block text-[11px] text-[#9E9CB5] mb-1">Country of registration</label>
            <input
              value={country}
              onChange={(e) => setCountry(e.target.value)}
              disabled={!canEditOrg}
              className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white disabled:opacity-50"
            />
          </div>
          <div>
            <label className="block text-[11px] text-[#9E9CB5] mb-1">Air Operator Certificate number</label>
            <input
              value={aocNumber}
              onChange={(e) => setAocNumber(e.target.value)}
              disabled={!canEditOrg}
              className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular disabled:opacity-50"
            />
          </div>
          <div>
            <label className="block text-[11px] text-[#9E9CB5] mb-1">Registered address</label>
            <input
              value={regAddress}
              onChange={(e) => setRegAddress(e.target.value)}
              disabled={!canEditOrg}
              className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white disabled:opacity-50"
            />
          </div>
          <div>
            <label className="block text-[11px] text-[#9E9CB5] mb-1">Operational address</label>
            <input
              value={opsAddress}
              onChange={(e) => setOpsAddress(e.target.value)}
              disabled={!canEditOrg}
              className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white disabled:opacity-50"
            />
          </div>
          <div>
            <label className="block text-[11px] text-[#9E9CB5] mb-1">Business contact email</label>
            <input
              value={businessEmail}
              onChange={(e) => setBusinessEmail(e.target.value)}
              disabled={!canEditOrg}
              className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white disabled:opacity-50"
            />
          </div>
        </div>

        {/* Region of Operation (Identified by Airport ICAO Code + Name) */}
        <div className="pt-4 border-t border-white/10 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-medium text-white flex items-center gap-2">
                <Globe2 className="w-3.5 h-3.5 text-sky-300" />
                <span>Region of Operation (Airports)</span>
              </h3>
              <p className="text-[11px] text-[#9E9CB5] mt-0.5">
                Identify every operating airfield by ICAO code and airport name for dispatch and charter matching.
              </p>
            </div>
            {canEditOrg && (
              <button
                type="button"
                onClick={() => setShowManualRegion((v) => !v)}
                className="text-[11px] text-sky-300 hover:text-sky-200 transition-colors whitespace-nowrap shrink-0"
              >
                {showManualRegion ? 'Hide manual entry' : '+ Enter ICAO manually'}
              </button>
            )}
          </div>

          {canEditOrg && (
            <AirportSearchInput
              placeholder="Search airfield by ICAO, IATA, airport name, or city (min 2 chars)..."
              clearOnSelect
              excludeIcaoCodes={operatingRegions.map((r) => r.icao_code)}
              onSelect={handleAddLookupAirport}
            />
          )}

          {canEditOrg && showManualRegion && (
            <NeoInset className="grid grid-cols-1 sm:grid-cols-4 gap-2.5 items-center">
              <input
                value={manualRegionIcao}
                onChange={(e) => setManualRegionIcao(e.target.value.toUpperCase())}
                maxLength={6}
                placeholder="ICAO (e.g. DNMM)"
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular uppercase"
              />
              <input
                value={manualRegionName}
                onChange={(e) => setManualRegionName(e.target.value)}
                placeholder="Full airport name"
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white sm:col-span-2"
              />
              <div className="flex gap-2">
                <input
                  value={manualRegionCountry}
                  onChange={(e) => setManualRegionCountry(e.target.value.toUpperCase())}
                  maxLength={3}
                  placeholder="Country"
                  className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular uppercase w-24"
                />
                <LiquidGlassButton
                  mode="blue"
                  size="xs"
                  disabled={manualRegionIcao.trim().length < 3 || !manualRegionName.trim()}
                  onClick={handleAddManualRegion}
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add</span>
                </LiquidGlassButton>
              </div>
            </NeoInset>
          )}

          {operatingRegions.length === 0 ? (
            <NeoInset className="text-xs text-[#9E9CB5]">
              No operating airports added yet. Search by ICAO code or airport name above to set your region of operation.
            </NeoInset>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              {operatingRegions.map((region) => {
                const meta = [
                  region.iata_code ? `IATA ${region.iata_code}` : null,
                  region.city,
                  region.country,
                ]
                  .filter(Boolean)
                  .join(' · ');

                return (
                  <div
                    key={region.icao_code}
                    className="bg-[#09090D] border border-white/10 rounded-xl px-3.5 py-2.5 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-display-syncopate text-sky-300 shrink-0">
                          {region.icao_code}
                        </span>
                        <span className="text-slate-500">—</span>
                        <span className="text-white font-medium truncate">
                          {region.airport_name}
                        </span>
                      </div>
                      {meta && (
                        <div className="text-[11px] text-[#9E9CB5] font-mono-tabular truncate">
                          {meta}
                        </div>
                      )}
                    </div>
                    {canEditOrg && (
                      <button
                        type="button"
                        onClick={() =>
                          setOperatingRegions((prev) =>
                            prev.filter((item) => item.icao_code !== region.icao_code),
                          )
                        }
                        aria-label={`Remove ${region.icao_code}`}
                        className="text-xs text-rose-300 hover:text-rose-200 transition-colors flex items-center gap-1 shrink-0 whitespace-nowrap"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Remove</span>
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3 text-xs text-[#9E9CB5]">
            <div>
              Business phone:{' '}
              <input
                value={businessPhone}
                onChange={(e) => setBusinessPhone(e.target.value)}
                disabled={!canEditOrg}
                className="ml-2 bg-[#09090D] border border-white/15 rounded-xl px-3 py-1.5 text-xs text-white font-mono-tabular disabled:opacity-50"
              />
            </div>
            {regionsDirty && (
              <span className="text-amber-300">Unsaved airport changes</span>
            )}
          </div>
          <LiquidGlassButton
            mode={canEditOrg ? 'blue' : 'locked'}
            disabled={!canEditOrg}
            onClick={() =>
              onUpdateOrganisation({
                trading_name: tradingName,
                incorporation_country: country,
                registered_address: regAddress,
                operational_address: opsAddress,
                business_email: businessEmail,
                business_phone: businessPhone,
                aoc_number: aocNumber,
                operating_regions: operatingRegions,
                operating_jurisdictions: operatingRegions.map(
                  (r) => `${r.icao_code} — ${r.airport_name}`,
                ),
              })
            }
          >
            Save company details
          </LiquidGlassButton>
        </div>
      </NeoCard>

      {/* Authorised Team Members */}
      <NeoCard className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h3 className="font-display-syncopate text-xs sm:text-sm text-white flex items-center gap-2">
              <Users className="w-4 h-4 text-sky-300" />
              <span>Team Members &amp; Access</span>
            </h3>
            <p className="text-xs text-[#9E9CB5] mt-0.5">
              Add colleagues who manage operations, compliance, or company payments.
            </p>
          </div>
        </div>

        {canManageMembers && (
          <NeoInset className="grid grid-cols-1 sm:grid-cols-4 gap-2.5">
            <input
              value={inviteName}
              onChange={(e) => setInviteName(e.target.value)}
              placeholder="Colleague full name"
              className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
            />
            <input
              value={inviteEmail}
              onChange={(e) => setInviteEmail(e.target.value)}
              placeholder="Work email"
              className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
            />
            <select
              value={inviteRole}
              onChange={(e) => setInviteRole(e.target.value as OperatorRole)}
              className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {humanizeRole(r)}
                </option>
              ))}
            </select>
            <LiquidGlassButton
              mode="blue"
              size="xs"
              onClick={async () => {
                if (!inviteEmail || !inviteName) return;
                await onInviteMember({
                  email: inviteEmail,
                  full_name: inviteName,
                  role: inviteRole,
                });
                setInviteEmail('');
                setInviteName('');
              }}
            >
              <UserPlus className="w-3.5 h-3.5" />
              <span>Invite team member</span>
            </LiquidGlassButton>
          </NeoInset>
        )}

        <div className="space-y-2.5">
          {members.map((m) => (
            <NeoInset
              key={m.id}
              className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
            >
              <div>
                <div className="text-white font-medium">
                  {m.full_name} · <span className="text-[#9E9CB5]">{m.email}</span>
                </div>
                <div className="text-[11px] text-[#9E9CB5] mt-0.5 flex items-center gap-2">
                  <span>Two-step sign-in: {m.mfa_enabled ? 'Enabled' : 'Not enabled'}</span>
                  <span>·</span>
                  <AuthoritativeStateText status={m.status} />
                </div>
              </div>
              <div className="flex items-center gap-2.5">
                <select
                  value={m.role}
                  disabled={!canManageMembers}
                  onChange={(e) => onUpdateMember(m.id, { role: e.target.value })}
                  className="bg-[#09090D] border border-white/15 rounded-xl px-2.5 py-1.5 text-xs text-white disabled:opacity-60"
                >
                  {ROLES.map((r) => (
                    <option key={r} value={r}>
                      {humanizeRole(r)}
                    </option>
                  ))}
                </select>
                {canManageMembers && m.status === 'ACTIVE' && (
                  <LiquidGlassButton
                    mode="crimson"
                    size="xs"
                    onClick={() => onUpdateMember(m.id, { status: 'REVOKED' })}
                  >
                    Remove access
                  </LiquidGlassButton>
                )}
              </div>
            </NeoInset>
          ))}
        </div>
      </NeoCard>

      {/* Account Security, New Invitation Onboarding & Closure */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <NeoCard className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="font-display-syncopate text-xs text-white flex items-center gap-2">
                <Lock className="w-4 h-4 text-emerald-300" />
                <span>Sign-In Security</span>
              </h3>
              <p className="text-[11px] text-[#9E9CB5] mt-0.5">
                Manage two-step verification and active devices
              </p>
            </div>
            <LiquidGlassButton
              mode={mfaEnabled ? 'emerald' : 'amber'}
              size="xs"
              disabled={mfaBusy}
              onClick={async () => {
                setSecurityError(null);
                if (mfaEnabled) {
                  setMfaDisableCode('');
                  setMfaPanelMode((prev) => (prev === 'disable' ? 'closed' : 'disable'));
                  return;
                }
                setMfaBusy(true);
                try {
                  const enrollment = await onBeginMfaEnrollment();
                  setMfaEnrollSecret(enrollment.secret);
                  setMfaConfirmCode('');
                  setMfaPanelMode('enroll');
                } catch (err) {
                  setSecurityError(err instanceof Error ? err.message : 'Could not start authenticator setup.');
                } finally {
                  setMfaBusy(false);
                }
              }}
            >
              {mfaEnabled ? 'Two-step verification on' : 'Turn on two-step verification'}
            </LiquidGlassButton>
          </div>

          {securityError && (
            <NeoInset className="text-xs text-rose-300 border-rose-500/30">{securityError}</NeoInset>
          )}

          {mfaPanelMode === 'enroll' && (
            <NeoInset className="space-y-2.5 text-xs border border-sky-400/25">
              <div className="text-white font-medium">Set up authenticator app</div>
              <p className="text-[11px] text-[#B4B2C8]">
                Add this key to Google Authenticator, Microsoft Authenticator, or 1Password, then enter the six-digit code below:
              </p>
              <div className="font-mono-tabular text-xs text-sky-300 break-all select-all bg-[#09090D] rounded-lg px-3 py-2 border border-white/10">
                {mfaEnrollSecret}
              </div>
              <div className="flex flex-wrap gap-2">
                <input
                  inputMode="numeric"
                  value={mfaConfirmCode}
                  onChange={(e) => setMfaConfirmCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="6-digit authenticator code"
                  className="min-w-0 flex-1 bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular"
                />
                <LiquidGlassButton
                  mode="emerald"
                  size="xs"
                  disabled={mfaBusy}
                  onClick={async () => {
                    setSecurityError(null);
                    if (!/^\d{6}$/.test(mfaConfirmCode.trim())) {
                      setSecurityError('Enter the six-digit code from your authenticator app.');
                      return;
                    }
                    setMfaBusy(true);
                    try {
                      const res = await onConfirmMfaEnrollment(mfaConfirmCode.trim());
                      setMfaRecoveryCodes(res.recovery_codes || []);
                      setMfaPanelMode('recovery');
                    } catch (err) {
                      setSecurityError(err instanceof Error ? err.message : 'Could not confirm authenticator code.');
                    } finally {
                      setMfaBusy(false);
                    }
                  }}
                >
                  Confirm
                </LiquidGlassButton>
              </div>
            </NeoInset>
          )}

          {mfaPanelMode === 'recovery' && (
            <NeoInset className="space-y-2.5 text-xs border border-emerald-400/25">
              <div className="text-emerald-300 font-medium">Save your one-time recovery codes</div>
              <div className="grid grid-cols-2 gap-1.5">
                {mfaRecoveryCodes.map((code) => (
                  <div key={code} className="bg-[#09090D] rounded-lg px-2 py-1.5 text-center font-mono-tabular text-[11px] text-white">
                    {code}
                  </div>
                ))}
              </div>
              <div className="flex justify-end">
                <LiquidGlassButton mode="blue" size="xs" onClick={() => setMfaPanelMode('closed')}>
                  Done
                </LiquidGlassButton>
              </div>
            </NeoInset>
          )}

          {mfaPanelMode === 'disable' && (
            <NeoInset className="space-y-2.5 text-xs border border-amber-400/25">
              <div className="text-white font-medium">Disable two-step verification</div>
              <p className="text-[11px] text-[#B4B2C8]">
                Enter a current authenticator code or unused recovery code to disable MFA.
              </p>
              <div className="flex flex-wrap gap-2">
                <input
                  value={mfaDisableCode}
                  onChange={(e) => setMfaDisableCode(e.target.value.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 24))}
                  placeholder="Authenticator or recovery code"
                  className="min-w-0 flex-1 bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white font-mono-tabular"
                />
                <LiquidGlassButton
                  mode="crimson"
                  size="xs"
                  disabled={mfaBusy}
                  onClick={async () => {
                    setSecurityError(null);
                    if (!mfaDisableCode.trim()) {
                      setSecurityError('Enter an authenticator or recovery code first.');
                      return;
                    }
                    setMfaBusy(true);
                    try {
                      await onDisableMfa(mfaDisableCode.trim());
                      setMfaPanelMode('closed');
                    } catch (err) {
                      setSecurityError(err instanceof Error ? err.message : 'Could not disable MFA.');
                    } finally {
                      setMfaBusy(false);
                    }
                  }}
                >
                  Disable MFA
                </LiquidGlassButton>
              </div>
            </NeoInset>
          )}

          {/* Change Sign-In Email (Post-Onboarding Email Switch) */}
          <NeoInset className="space-y-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-white font-medium flex items-center gap-2">
                <Mail className="w-3.5 h-3.5 text-sky-300" />
                <span>Sign-In Email Address</span>
              </div>
              <span className="text-[11px] text-sky-300 font-mono-tabular">{currentUserEmail}</span>
            </div>
            {onboardingEmail && onboardingEmail !== currentUserEmail && (
              <div className="text-[11px] text-[#9E9CB5]">
                Original onboarding mail: <span className="font-mono-tabular">{onboardingEmail}</span>
              </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                type="email"
                value={newLoginEmail}
                onChange={(e) => setNewLoginEmail(e.target.value)}
                placeholder="New sign-in email address"
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
              />
              {passwordConfigured && (
                <div className="relative">
                  <input
                    type={showEmailConfirmPwd ? 'text' : 'password'}
                    value={emailConfirmPassword}
                    onChange={(e) => setEmailConfirmPassword(e.target.value)}
                    placeholder="Current password to confirm"
                    className="w-full bg-[#09090D] border border-white/15 rounded-xl pl-3 pr-9 py-2 text-xs text-white"
                  />
                  <button
                    type="button"
                    aria-label={showEmailConfirmPwd ? 'Hide password' : 'Show password'}
                    onClick={() => setShowEmailConfirmPwd((v) => !v)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#9E9CB5] hover:text-white"
                  >
                    {showEmailConfirmPwd ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-[11px] text-[#B4B2C8] cursor-pointer">
                <input
                  type="checkbox"
                  checked={syncBusinessEmail}
                  onChange={(e) => setSyncBusinessEmail(e.target.checked)}
                />
                <span>Also update company business email</span>
              </label>
              <LiquidGlassButton
                mode="blue"
                size="xs"
                onClick={async () => {
                  setSecurityError(null);
                  if (!newLoginEmail.trim()) {
                    setSecurityError('Enter the new email address first.');
                    return;
                  }
                  const requestedEmail = newLoginEmail.trim().toLowerCase();
                  await onChangeLoginEmail({
                    new_email: requestedEmail,
                    ...(passwordConfigured ? { current_password: emailConfirmPassword } : {}),
                    update_business_email: syncBusinessEmail,
                  });
                  setPendingEmailValue(requestedEmail);
                  setPendingBusinessEmailSync(syncBusinessEmail);
                  setEmailChangePending(true);
                  setNewLoginEmail('');
                  setEmailConfirmPassword('');
                }}
              >
                Update Login Email
              </LiquidGlassButton>
            </div>
          </NeoInset>

          {emailChangePending && (
            <NeoInset className="space-y-2.5 text-xs">
              <div className="text-white font-medium">Confirm new sign-in email</div>
              <p className="text-[#B4B2C8]">A one-time code has been sent to {pendingEmailValue}. Your current sign-in email remains active until confirmation.</p>
              <div className="flex flex-wrap gap-2">
                <input
                  value={emailChangeToken}
                  onChange={(e) => setEmailChangeToken(e.target.value)}
                  placeholder="Paste confirmation code"
                  className="min-w-0 flex-1 bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                />
                <LiquidGlassButton
                  mode="emerald"
                  size="xs"
                  onClick={async () => {
                    setSecurityError(null);
                    if (!emailChangeToken.trim()) { setSecurityError('Enter the confirmation code sent to your new email.'); return; }
                    await onConfirmLoginEmailChange(emailChangeToken.trim());
                    if (pendingBusinessEmailSync) setBusinessEmail(pendingEmailValue);
                    setEmailChangePending(false);
                    setEmailChangeToken('');
                    setPendingEmailValue('');
                    setPendingBusinessEmailSync(false);
                  }}
                >
                  Confirm Email
                </LiquidGlassButton>
              </div>
            </NeoInset>
          )}

          {/* Set or Update Password */}
          <NeoInset className="space-y-2.5 text-xs">
            <div className="text-white font-medium">
              {passwordConfigured ? 'Update Password' : 'Set Permanent Sign-In Password'}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {passwordConfigured && (
                <div className="relative">
                  <input
                    type={showCurrentPwd ? 'text' : 'password'}
                    value={currentPwd}
                    onChange={(e) => setCurrentPwd(e.target.value)}
                    placeholder="Current password"
                    className="w-full bg-[#09090D] border border-white/15 rounded-xl pl-3 pr-9 py-2 text-xs text-white"
                  />
                  <button
                    type="button"
                    aria-label={showCurrentPwd ? 'Hide password' : 'Show password'}
                    onClick={() => setShowCurrentPwd((v) => !v)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#9E9CB5] hover:text-white"
                  >
                    {showCurrentPwd ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              )}
              <div className="relative">
                <input
                  type={showNewPwd ? 'text' : 'password'}
                  value={newPwd}
                  onChange={(e) => setNewPwd(e.target.value)}
                  placeholder="New password (min 12 chars)"
                  className="w-full bg-[#09090D] border border-white/15 rounded-xl pl-3 pr-9 py-2 text-xs text-white"
                />
                <button
                  type="button"
                  aria-label={showNewPwd ? 'Hide password' : 'Show password'}
                  onClick={() => setShowNewPwd((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#9E9CB5] hover:text-white"
                >
                  {showNewPwd ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
              <div className="relative">
                <input
                  type={showConfirmPwd ? 'text' : 'password'}
                  value={confirmPwd}
                  onChange={(e) => setConfirmPwd(e.target.value)}
                  placeholder="Confirm password"
                  className="w-full bg-[#09090D] border border-white/15 rounded-xl pl-3 pr-9 py-2 text-xs text-white"
                />
                <button
                  type="button"
                  aria-label={showConfirmPwd ? 'Hide password' : 'Show password'}
                  onClick={() => setShowConfirmPwd((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#9E9CB5] hover:text-white"
                >
                  {showConfirmPwd ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
            </div>
            <div className="flex justify-end">
              <LiquidGlassButton
                mode="emerald"
                size="xs"
                onClick={async () => {
                  setSecurityError(null);
                  if (newPwd.length < 12) {
                    setSecurityError('Password must be at least 12 characters.');
                    return;
                  }
                  if (newPwd !== confirmPwd) {
                    setSecurityError('Passwords do not match.');
                    return;
                  }
                  await onSetPassword({
                    ...(passwordConfigured ? { current_password: currentPwd } : {}),
                    new_password: newPwd,
                  });
                  setCurrentPwd('');
                  setNewPwd('');
                  setConfirmPwd('');
                }}
              >
                {passwordConfigured ? 'Save New Password' : 'Save Password'}
              </LiquidGlassButton>
            </div>
          </NeoInset>

          <div className="space-y-2 max-h-52 overflow-y-auto pr-1">
            {sessions.map((s) => (
              <NeoInset key={s.sid} className="flex items-center justify-between gap-3 text-xs">
                <div className="min-w-0">
                  <div className="text-white truncate">Active browser session</div>
                  <div className="text-[11px] text-[#9E9CB5] truncate">
                    Signed in {new Date(s.created_at).toLocaleDateString()}
                  </div>
                </div>
                <LiquidGlassButton mode="crimson" size="xs" onClick={() => onRevokeSession(s.sid)}>
                  Sign out device
                </LiquidGlassButton>
              </NeoInset>
            ))}
          </div>

          <div className="pt-3 border-t border-white/10 flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs text-[#9E9CB5]">
              Want to register another company with an access code?
            </span>
            <LiquidGlassButton mode="blue" size="xs" onClick={onOpenOnboarding}>
              <KeyRound className="w-3.5 h-3.5" />
              <span>Enter access code</span>
            </LiquidGlassButton>
          </div>
        </NeoCard>

        <NeoCard className="space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-display-syncopate text-xs text-white flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-amber-300" />
              <span>Account Closure</span>
            </h3>
            <AuthoritativeStateText status={closureStatus.closure_status} />
          </div>
          <NeoInset className="space-y-3 text-xs">
            <p className="text-[#B4B2C8]">
              An account can only be closed once all active missions and open payments are completed. Financial history is preserved for legal compliance.
            </p>
            {closureStatus.blockers.length > 0 && (
              <div className="space-y-1 text-amber-300">
                {closureStatus.blockers.map((b, i) => (
                  <div key={i}>• {b}</div>
                ))}
              </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <input
                value={closureReason}
                onChange={(e) => setClosureReason(e.target.value)}
                disabled={!canCloseAccount}
                placeholder="Reason"
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
              />
              <input
                type="date"
                value={closureDate}
                onChange={(e) => setClosureDate(e.target.value)}
                disabled={!canCloseAccount}
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
              />
              <LiquidGlassButton
                mode={canCloseAccount ? 'crimson' : 'locked'}
                size="xs"
                disabled={!canCloseAccount}
                onClick={() =>
                  onRequestClosure({
                    reason: closureReason,
                    requested_effective_date: closureDate,
                  })
                }
              >
                Request closure
              </LiquidGlassButton>
            </div>
          </NeoInset>
        </NeoCard>
      </div>
    </div>
  );
};
