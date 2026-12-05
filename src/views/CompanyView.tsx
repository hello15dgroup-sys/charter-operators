import React, { useState } from 'react';
import { Building, KeyRound, Lock, Mail, ShieldAlert, UserPlus, Users } from 'lucide-react';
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
  ClosureStatusInfo,
  MemberItem,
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
  onSetPassword: (payload: { current_password?: string; new_password: string }) => Promise<void>;
  onInviteMember: (payload: { email: string; full_name: string; role: string }) => Promise<void>;
  onUpdateMember: (id: string, payload: { role?: string; status?: string }) => Promise<void>;
  onToggleMfa: (enable: boolean) => Promise<void>;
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
  onSetPassword,
  onInviteMember,
  onUpdateMember,
  onToggleMfa,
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

  const [newLoginEmail, setNewLoginEmail] = useState('');
  const [emailConfirmPassword, setEmailConfirmPassword] = useState('');
  const [syncBusinessEmail, setSyncBusinessEmail] = useState(true);
  const [currentPwd, setCurrentPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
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
              Your registered company name ({displayName}) represents your organisation across 15D Wings.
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

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs text-[#9E9CB5]">
            Business phone:{' '}
            <input
              value={businessPhone}
              onChange={(e) => setBusinessPhone(e.target.value)}
              disabled={!canEditOrg}
              className="ml-2 bg-[#09090D] border border-white/15 rounded-xl px-3 py-1.5 text-xs text-white font-mono-tabular disabled:opacity-50"
            />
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
              onClick={() => onToggleMfa(!mfaEnabled)}
            >
              {mfaEnabled ? 'Two-step verification on' : 'Turn on two-step verification'}
            </LiquidGlassButton>
          </div>

          {securityError && (
            <NeoInset className="text-xs text-rose-300 border-rose-500/30">{securityError}</NeoInset>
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
                <input
                  type="password"
                  value={emailConfirmPassword}
                  onChange={(e) => setEmailConfirmPassword(e.target.value)}
                  placeholder="Current password to confirm"
                  className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                />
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
                  await onChangeLoginEmail({
                    new_email: newLoginEmail.trim(),
                    ...(passwordConfigured ? { current_password: emailConfirmPassword } : {}),
                    update_business_email: syncBusinessEmail,
                  });
                  if (syncBusinessEmail) setBusinessEmail(newLoginEmail.trim().toLowerCase());
                  setNewLoginEmail('');
                  setEmailConfirmPassword('');
                }}
              >
                Update Login Email
              </LiquidGlassButton>
            </div>
          </NeoInset>

          {/* Set or Update Password */}
          <NeoInset className="space-y-2.5 text-xs">
            <div className="text-white font-medium">
              {passwordConfigured ? 'Update Password' : 'Set Permanent Sign-In Password'}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {passwordConfigured && (
                <input
                  type="password"
                  value={currentPwd}
                  onChange={(e) => setCurrentPwd(e.target.value)}
                  placeholder="Current password"
                  className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                />
              )}
              <input
                type="password"
                value={newPwd}
                onChange={(e) => setNewPwd(e.target.value)}
                placeholder="New password (min 8 chars)"
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
              />
              <input
                type="password"
                value={confirmPwd}
                onChange={(e) => setConfirmPwd(e.target.value)}
                placeholder="Confirm password"
                className="bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
              />
            </div>
            <div className="flex justify-end">
              <LiquidGlassButton
                mode="emerald"
                size="xs"
                onClick={async () => {
                  setSecurityError(null);
                  if (newPwd.length < 8) {
                    setSecurityError('Password must be at least 8 characters.');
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
