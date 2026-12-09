import React, { useState } from 'react';
import { ArrowRight, CheckCircle2, KeyRound, Link2, Mail, X } from 'lucide-react';
import { ApiError, occApi } from '../lib/api';
import { friendlyAccessCodeError } from '../lib/plainLanguage';
import { LiquidGlassButton } from './LiquidGlassButton';
import { NeoCard, NeoInset } from './NeumorphicPrimitives';

interface OnboardingWelcomeModalProps {
  open: boolean;
  onClose: () => void;
  onCompleted: () => Promise<void>;
}

export const OnboardingWelcomeModal: React.FC<OnboardingWelcomeModalProps> = ({
  open,
  onClose,
  onCompleted,
}) => {
  const [stage, setStage] = useState<'pair' | 'handoff' | 'confirmed'>('pair');
  const [onboardingEmail, setOnboardingEmail] = useState('');
  const [accessCode, setAccessCode] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  async function handlePairedAuth(e: React.FormEvent) {
    e.preventDefault();
    setErrorMessage(null);
    setStatusMessage(null);
    setBusy(true);
    try {
      const res = await occApi.loginWithAccessCode(onboardingEmail.trim(), accessCode.trim());
      setStatusMessage(
        `Paired access credential confirmed for ${res.user.email}. Update your email or set a password below.`,
      );
      setStage('handoff');
    } catch (err) {
      const code = err instanceof ApiError ? err.code : '';
      setErrorMessage(
        err instanceof ApiError && err.message ? err.message : friendlyAccessCodeError(code),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveHandoff(e: React.FormEvent) {
    e.preventDefault();
    setErrorMessage(null);

    const trimmedNewEmail = newEmail.trim().toLowerCase();
    if (newPassword && newPassword.length < 12) {
      setErrorMessage('Please choose a password with at least 12 characters.');
      return;
    }
    if (newPassword && newPassword !== confirmPassword) {
      setErrorMessage('Passwords do not match.');
      return;
    }

    setBusy(true);
    try {
      if (trimmedNewEmail && trimmedNewEmail !== onboardingEmail.trim().toLowerCase()) {
        await occApi.changeEmail({
          new_email: trimmedNewEmail,
          update_business_email: true,
        });
      }
      if (newPassword) {
        await occApi.setPassword({ new_password: newPassword });
      }
      setStatusMessage('Your workspace is ready.');
      setStage('confirmed');
    } catch (err) {
      setErrorMessage(
        err instanceof ApiError ? err.message : 'Unable to save your updated account settings.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/85 backdrop-blur-md flex items-center justify-center p-4">
      <NeoCard className="max-w-lg w-full space-y-5 relative">
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="absolute top-5 right-5 w-9 h-9 rounded-full neo-icon-btn flex items-center justify-center text-slate-300"
        >
          <X className="w-4 h-4" />
        </button>

        {stage === 'pair' && (
          <form onSubmit={handlePairedAuth} className="space-y-4">
            <div className="w-11 h-11 rounded-full neo-icon-btn flex items-center justify-center text-sky-300">
              <KeyRound className="w-5 h-5" />
            </div>
            <div>
              <div className="text-[11px] text-[#9E9CB5] uppercase tracking-widest">
                Paired Onboarding Access
              </div>
              <h2 className="font-display-syncopate text-base text-white mt-1">
                Authenticate Workspace Pair
              </h2>
              <p className="text-xs text-[#CBD5E1] mt-1.5">
                Enter the onboarding email and the paired access code generated for it.
              </p>
            </div>

            <NeoInset className="space-y-3">
              <div>
                <label className="block text-[11px] text-[#9E9CB5] mb-1">
                  Onboarding email address
                </label>
                <input
                  required
                  type="email"
                  value={onboardingEmail}
                  onChange={(e) => setOnboardingEmail(e.target.value)}
                  placeholder="Email matched to your code"
                  className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white"
                />
              </div>
              <div className="flex items-center gap-2 text-[10px] uppercase tracking-widest text-sky-300/80">
                <span className="h-px flex-1 bg-white/10" />
                <span className="flex items-center gap-1">
                  <Link2 className="w-3 h-3" /> paired with
                </span>
                <span className="h-px flex-1 bg-white/10" />
              </div>
              <div>
                <label className="block text-[11px] text-[#9E9CB5] mb-1">Access code</label>
                <input
                  required
                  value={accessCode}
                  onChange={(e) => setAccessCode(e.target.value)}
                  placeholder="Access code from onboarding"
                  className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-sm text-white font-mono-tabular"
                />
              </div>
            </NeoInset>

            {errorMessage && (
              <div className="text-xs text-red-300 bg-red-500/10 border border-red-400/25 rounded-xl px-3.5 py-2.5">
                {errorMessage}
              </div>
            )}

            <LiquidGlassButton mode="blue" type="submit" disabled={busy} className="w-full">
              <span>{busy ? 'Verifying Pair...' : 'Verify Pair & Continue'}</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </LiquidGlassButton>
          </form>
        )}

        {stage === 'handoff' && (
          <form onSubmit={handleSaveHandoff} className="space-y-4">
            <div className="w-11 h-11 rounded-full neo-icon-btn flex items-center justify-center text-sky-300">
              <Mail className="w-5 h-5" />
            </div>
            <div>
              <div className="text-[11px] text-emerald-300">{statusMessage}</div>
              <h2 className="font-display-syncopate text-base text-white mt-1">
                Update Sign-In Email &amp; Password
              </h2>
            </div>

            <NeoInset className="space-y-3">
              <div>
                <label className="block text-[11px] text-[#9E9CB5] mb-1">
                  New sign-in email (leave blank to keep {onboardingEmail})
                </label>
                <input
                  type="email"
                  value={newEmail}
                  onChange={(e) => setNewEmail(e.target.value)}
                  placeholder="Preferred airline email"
                  className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] text-[#9E9CB5] mb-1">
                    Set password (optional)
                  </label>
                  <input
                    type="password"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="Min 12 characters"
                    className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-[#9E9CB5] mb-1">Confirm password</label>
                  <input
                    type="password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3 py-2 text-xs text-white"
                  />
                </div>
              </div>
            </NeoInset>

            {errorMessage && (
              <div className="text-xs text-red-300 bg-red-500/10 border border-red-400/25 rounded-xl px-3.5 py-2.5">
                {errorMessage}
              </div>
            )}

            <LiquidGlassButton mode="emerald" type="submit" disabled={busy} className="w-full">
              <span>{busy ? 'Saving...' : 'Save & Continue'}</span>
            </LiquidGlassButton>
          </form>
        )}

        {stage === 'confirmed' && (
          <div className="space-y-4">
            <div className="w-11 h-11 rounded-full neo-icon-btn flex items-center justify-center text-emerald-300">
              <CheckCircle2 className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-display-syncopate text-base text-white">Welcome aboard.</h2>
              <p className="text-xs text-emerald-300 mt-1.5">{statusMessage}</p>
            </div>
            <LiquidGlassButton
              mode="emerald"
              onClick={async () => {
                await onCompleted();
                onClose();
              }}
              className="w-full"
            >
              <span>Enter workspace</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </LiquidGlassButton>
          </div>
        )}
      </NeoCard>
    </div>
  );
};
