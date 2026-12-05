import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  KeyRound,
  Link2,
  Lock,
  Mail,
  Plane,
  ShieldCheck,
  UserPlus,
} from 'lucide-react';
import { LiquidGlassButton } from '../components/LiquidGlassButton';
import { NeoCard, NeoInset } from '../components/NeumorphicPrimitives';
import { ApiError, occApi } from '../lib/api';
import { friendlyAccessCodeError } from '../lib/plainLanguage';
import type { AuthConfigResponse } from '../types/occ';

interface AuthViewProps {
  authConfig: AuthConfigResponse;
  initialMode?: 'paired' | 'login' | 'register' | 'verify' | 'reset' | 'bootstrap';
  initialEmail?: string;
  initialToken?: string;
  initialAccessCode?: string;
  onAuthenticated: () => Promise<void>;
}

export const AuthView: React.FC<AuthViewProps> = ({
  authConfig,
  initialMode,
  initialEmail = '',
  initialToken = '',
  initialAccessCode = '',
  onAuthenticated,
}) => {
  const resolvedDefaultMode: 'paired' | 'login' | 'verify' | 'reset' | 'bootstrap' | 'handoff' =
    initialMode === 'verify' ||
    initialMode === 'reset' ||
    initialMode === 'bootstrap' ||
    initialMode === 'login'
      ? initialMode
      : 'paired';

  const [mode, setMode] = useState<
    'paired' | 'login' | 'verify' | 'reset' | 'bootstrap' | 'handoff'
  >(resolvedDefaultMode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Primary: Paired Access Code + Onboarding Email Authentication
  const [pairedEmail, setPairedEmail] = useState(initialEmail);
  const [pairedCode, setPairedCode] = useState(initialAccessCode);
  const [showFullRegForm, setShowFullRegForm] = useState(false);
  const [regName, setRegName] = useState('');
  const [regCompany, setRegCompany] = useState('');
  const [regNumber, setRegNumber] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regConfirm, setRegConfirm] = useState('');

  // Step 2 Post-Code Handoff: Operator Changes Email & Secures Account
  const [authenticatedOnboardingEmail, setAuthenticatedOnboardingEmail] = useState('');
  const [handoffNewEmail, setHandoffNewEmail] = useState('');
  const [handoffSyncBusinessEmail, setHandoffSyncBusinessEmail] = useState(true);
  const [handoffPassword, setHandoffPassword] = useState('');
  const [handoffConfirmPassword, setHandoffConfirmPassword] = useState('');

  // Returning Operator: Email & Password Sign In
  const [loginEmail, setLoginEmail] = useState(initialEmail);
  const [loginPassword, setLoginPassword] = useState('');

  // Verify Email
  const [verifyEmail, setVerifyEmail] = useState(initialEmail);
  const [verifyToken, setVerifyToken] = useState(initialToken);

  // Forgot / Reset Password
  const [resetStep, setResetStep] = useState<'request' | 'confirm'>(
    initialToken && initialMode === 'reset' ? 'confirm' : 'request',
  );
  const [resetEmail, setResetEmail] = useState('');
  const [resetToken, setResetToken] = useState(initialToken);
  const [newPassword, setNewPassword] = useState('');

  // First-Run Platform Admin Bootstrap (secondary setup option)
  const [bootName, setBootName] = useState('');
  const [bootEmail, setBootEmail] = useState('');
  const [bootPassword, setBootPassword] = useState('');
  const [bootConfirm, setBootConfirm] = useState('');

  useEffect(() => {
    if (initialMode === 'verify' && initialEmail && initialToken) {
      setMode('verify');
      setVerifyEmail(initialEmail);
      setVerifyToken(initialToken);
    } else if (initialMode === 'reset' && initialToken) {
      setMode('reset');
      setResetStep('confirm');
      setResetToken(initialToken);
    } else if (initialAccessCode || initialEmail) {
      setMode('paired');
      if (initialAccessCode) setPairedCode(initialAccessCode);
      if (initialEmail) setPairedEmail(initialEmail);
    }
  }, [initialMode, initialEmail, initialToken, initialAccessCode]);

  async function handlePairedCodeLogin(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await occApi.loginWithAccessCode(pairedEmail.trim(), pairedCode.trim());
      if (res.is_new_workspace || res.user.password_configured === false) {
        setAuthenticatedOnboardingEmail(res.user.email);
        setNotice(
          `Paired credential verified for ${res.user.email}. You can now change your sign-in email and set a password before opening your command center.`,
        );
        setMode('handoff');
      } else {
        await onAuthenticated();
      }
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message || friendlyAccessCodeError(err.code));
      } else {
        setError('Could not authenticate that onboarding email and access code pair.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleCompleteHandoff(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);

    const targetNewEmail = handoffNewEmail.trim().toLowerCase();
    const wantsEmailChange =
      targetNewEmail.length > 0 && targetNewEmail !== authenticatedOnboardingEmail.toLowerCase();
    const wantsPassword = handoffPassword.length > 0;

    if (wantsPassword && handoffPassword.length < 8) {
      setError('Please choose a password with at least 8 characters.');
      return;
    }
    if (wantsPassword && handoffPassword !== handoffConfirmPassword) {
      setError('Passwords do not match.');
      return;
    }

    setBusy(true);
    try {
      if (wantsEmailChange) {
        await occApi.changeEmail({
          new_email: targetNewEmail,
          update_business_email: handoffSyncBusinessEmail,
        });
      }
      if (wantsPassword) {
        await occApi.setPassword({
          new_password: handoffPassword,
        });
      }
      await onAuthenticated();
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : 'Could not save your updated login settings right now.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleValidateAndExpandReg() {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await occApi.validateAccessCode(pairedCode.trim(), pairedEmail.trim());
      setNotice('Email and access code pair verified. Complete your operator profile below.');
      setShowFullRegForm(true);
    } catch (err) {
      const code = err instanceof ApiError ? err.code : '';
      setError(
        err instanceof ApiError && err.message ? err.message : friendlyAccessCodeError(code),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleFullRegister(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    if (regPassword !== regConfirm) {
      setError('Passwords do not match.');
      return;
    }
    if (regPassword.length < 8) {
      setError('Please choose a password with at least 8 characters.');
      return;
    }
    setBusy(true);
    try {
      const res = await occApi.registerWithAccessCode({
        access_code: pairedCode.trim(),
        email: pairedEmail.trim(),
        full_name: regName.trim(),
        password: regPassword,
        legal_name: regCompany.trim() || `${regName.trim()} Aviation Ltd`,
        registration_number: regNumber.trim() || `RC-${Math.floor(100000 + Math.random() * 899999)}`,
      });
      setVerifyEmail(res.email);
      if (res.verification_token_preview) {
        setVerifyToken(res.verification_token_preview);
      }
      setNotice(
        res.mail_dispatched
          ? `We emailed a verification code and link to ${res.email}.`
          : 'Account created. Enter the verification code sent to your email.',
      );
      setMode('verify');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Registration could not be completed.');
    } finally {
      setBusy(false);
    }
  }

  async function handlePasswordLogin(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await occApi.login(loginEmail.trim(), loginPassword);
      await onAuthenticated();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'EMAIL_NOT_VERIFIED') {
        setVerifyEmail(loginEmail.trim());
        setMode('verify');
        setError('Please verify your email address before signing in.');
      } else {
        setError(err instanceof ApiError ? err.message : 'Could not sign in right now.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleVerifyEmail(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await occApi.verifyEmail(verifyEmail.trim(), verifyToken.trim());
      await onAuthenticated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Verification code could not be confirmed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleResendVerification() {
    if (!verifyEmail.trim()) {
      setError('Enter your registered email address first.');
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const res = await occApi.resendVerification(verifyEmail.trim());
      if (res.verification_token_preview) {
        setVerifyToken(res.verification_token_preview);
      }
      setNotice(
        res.mail_dispatched
          ? `A fresh verification email was sent to ${verifyEmail.trim()}.`
          : 'Verification request recorded.',
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not resend email.');
    } finally {
      setBusy(false);
    }
  }

  async function handleForgotPassword(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await occApi.forgotPassword(resetEmail.trim());
      setNotice(res.message);
      setResetStep('confirm');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not send reset email.');
    } finally {
      setBusy(false);
    }
  }

  async function handleResetPassword(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    if (newPassword.length < 8) {
      setError('New password must be at least 8 characters.');
      return;
    }
    setBusy(true);
    try {
      await occApi.resetPassword(resetToken.trim(), newPassword);
      setNotice('Your password has been updated. Sign in below using your email and new password.');
      setMode('login');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reset password.');
    } finally {
      setBusy(false);
    }
  }

  async function handleBootstrap(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    if (bootPassword !== bootConfirm) {
      setError('Passwords do not match.');
      return;
    }
    if (bootPassword.length < 8) {
      setError('Please choose a password with at least 8 characters.');
      return;
    }
    setBusy(true);
    try {
      await occApi.bootstrapPlatformAdmin({
        email: bootEmail.trim(),
        full_name: bootName.trim(),
        password: bootPassword,
      });
      await onAuthenticated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Setup could not be completed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#09090D] text-[#F8FAFC] flex items-center justify-center p-4 sm:p-6">
      <div className="w-full max-w-xl space-y-5">
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <span className="w-5 h-1 rounded-full silver-beam-bar" />
            <div>
              <h1 className="font-display-syncopate text-base sm:text-lg text-white">
                15D WINGS
              </h1>
              <div className="text-[11px] text-[#9E9CB5] tracking-widest uppercase">
                Operators Command Center
              </div>
            </div>
          </div>
          <div className="w-10 h-10 rounded-full neo-icon-btn flex items-center justify-center text-sky-300">
            <Plane className="w-4 h-4" />
          </div>
        </div>

        <NeoCard className="space-y-5">
          {/* Primary Navigation Tabs (Hidden during Step 2 Post-Code Handoff) */}
          {mode !== 'handoff' && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-2">
                <LiquidGlassButton
                  mode={mode === 'paired' ? 'blue' : 'locked'}
                  size="xs"
                  onClick={() => {
                    setError(null);
                    setNotice(null);
                    setShowFullRegForm(false);
                    setMode('paired');
                  }}
                >
                  <KeyRound className="w-3.5 h-3.5" />
                  <span>Paired Access Code</span>
                </LiquidGlassButton>

                <LiquidGlassButton
                  mode={mode === 'login' ? 'blue' : 'locked'}
                  size="xs"
                  onClick={() => {
                    setError(null);
                    setNotice(null);
                    setMode('login');
                  }}
                >
                  <Lock className="w-3.5 h-3.5" />
                  <span>Password Sign In</span>
                </LiquidGlassButton>
              </div>

              {authConfig.needs_bootstrap && (
                <LiquidGlassButton
                  mode={mode === 'bootstrap' ? 'emerald' : 'locked'}
                  size="xs"
                  onClick={() => {
                    setError(null);
                    setNotice(null);
                    setMode('bootstrap');
                  }}
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>Controller Setup</span>
                </LiquidGlassButton>
              )}
            </div>
          )}

          {notice && (
            <NeoInset className="text-xs text-sky-200 border border-sky-400/30">
              {notice}
            </NeoInset>
          )}
          {error && (
            <NeoInset className="text-xs text-rose-300 border border-rose-500/30">
              {error}
            </NeoInset>
          )}

          {/* STEP 1 (DEFAULT): Paired Onboarding Email + Access Code Authentication */}
          {mode === 'paired' && !showFullRegForm && (
            <form onSubmit={handlePairedCodeLogin} className="space-y-4">
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-medium text-white">
                    Operator Sign In — Paired Email &amp; Access Code
                  </div>
                  <span className="inline-flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-sky-300 px-2.5 py-0.5 rounded-full border border-sky-400/30 bg-sky-500/10">
                    <Link2 className="w-3 h-3" />
                    <span>Matched Onboarding Pair</span>
                  </span>
                </div>
                <p className="text-xs text-[#9E9CB5]">
                  Enter the onboarding email address and the paired access code generated for it. After authenticating, you can update your sign-in email and set a password.
                </p>
              </div>

              <NeoInset className="space-y-3 border border-white/10">
                <div>
                  <label className="block text-[11px] text-[#B4B2C8] mb-1">
                    Onboarding Email Address
                  </label>
                  <input
                    required
                    type="email"
                    value={pairedEmail}
                    onChange={(e) => setPairedEmail(e.target.value)}
                    placeholder="Email address matched to your code"
                    className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white"
                  />
                </div>

                <div className="flex items-center gap-2 text-[10px] uppercase tracking-widest text-[#9E9CB5] px-1">
                  <span className="h-px flex-1 bg-white/10" />
                  <span className="flex items-center gap-1 text-sky-300/90">
                    <Link2 className="w-3 h-3" />
                    paired with
                  </span>
                  <span className="h-px flex-1 bg-white/10" />
                </div>

                <div>
                  <label className="block text-[11px] text-[#B4B2C8] mb-1">
                    Onboarding Access Code
                  </label>
                  <input
                    required
                    value={pairedCode}
                    onChange={(e) => setPairedCode(e.target.value)}
                    placeholder="Paste access code generated from onboarding"
                    className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white font-mono-tabular"
                  />
                </div>
              </NeoInset>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  disabled={busy || !pairedCode.trim() || !pairedEmail.trim()}
                  onClick={handleValidateAndExpandReg}
                  className="text-xs text-[#9E9CB5] hover:text-sky-300 disabled:opacity-40"
                >
                  Enter company registration details first
                </button>
                <LiquidGlassButton mode="blue" type="submit" disabled={busy}>
                  <span>{busy ? 'Verifying Pair...' : 'Verify Pair & Sign In'}</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </LiquidGlassButton>
              </div>
            </form>
          )}

          {/* Optional Expanded Company Registration with Paired Code */}
          {mode === 'paired' && showFullRegForm && (
            <form onSubmit={handleFullRegister} className="space-y-4">
              <div>
                <div className="text-xs font-medium text-white">
                  Complete Operator Registration
                </div>
                <p className="text-xs text-[#9E9CB5] mt-1">
                  Paired email <span className="text-sky-300">{pairedEmail}</span> and code{' '}
                  <span className="font-mono-tabular text-sky-300">{pairedCode}</span> confirmed.
                </p>
              </div>
              <NeoInset className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <input
                    required
                    value={regCompany}
                    onChange={(e) => setRegCompany(e.target.value)}
                    placeholder="Registered company name"
                    className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white"
                  />
                  <input
                    required
                    value={regNumber}
                    onChange={(e) => setRegNumber(e.target.value)}
                    placeholder="Company registration number"
                    className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white font-mono-tabular"
                  />
                </div>
                <input
                  required
                  value={regName}
                  onChange={(e) => setRegName(e.target.value)}
                  placeholder="Account holder full name"
                  className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white"
                />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <input
                    required
                    type="password"
                    value={regPassword}
                    onChange={(e) => setRegPassword(e.target.value)}
                    placeholder="Password (min 8 chars)"
                    className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white"
                  />
                  <input
                    required
                    type="password"
                    value={regConfirm}
                    onChange={(e) => setRegConfirm(e.target.value)}
                    placeholder="Confirm password"
                    className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white"
                  />
                </div>
              </NeoInset>
              <div className="flex items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() => setShowFullRegForm(false)}
                  className="text-xs text-[#9E9CB5] hover:text-white"
                >
                  Back to paired sign in
                </button>
                <LiquidGlassButton mode="blue" type="submit" disabled={busy}>
                  <span>{busy ? 'Creating workspace...' : 'Create Account'}</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </LiquidGlassButton>
              </div>
            </form>
          )}

          {/* STEP 2 (DIRECTLY AFTER PAIRED CODE AUTH): Change Onboarding Email & Set Password */}
          {mode === 'handoff' && (
            <form onSubmit={handleCompleteHandoff} className="space-y-4">
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-medium text-white">
                    Step 2 · Update Your Sign-In Email &amp; Secure Workspace
                  </div>
                  <span className="inline-flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-emerald-300 px-2.5 py-0.5 rounded-full border border-emerald-400/30 bg-emerald-500/10">
                    <CheckCircle2 className="w-3 h-3" />
                    <span>Code Pair Verified</span>
                  </span>
                </div>
                <p className="text-xs text-[#9E9CB5]">
                  Your onboarding credential (<span className="text-white">{authenticatedOnboardingEmail}</span>) is authenticated. Change your login email below if you want to switch from your onboarding email, and set a password for future visits.
                </p>
              </div>

              <NeoInset className="space-y-3">
                <div className="flex items-center justify-between gap-2 text-[11px] pb-2 border-b border-white/10">
                  <span className="text-[#9E9CB5]">Authenticated onboarding email</span>
                  <span className="text-sky-300 font-mono-tabular">
                    {authenticatedOnboardingEmail}
                  </span>
                </div>

                <div>
                  <label className="block text-[11px] text-[#B4B2C8] mb-1">
                    New Sign-In Email Address
                  </label>
                  <input
                    type="email"
                    value={handoffNewEmail}
                    onChange={(e) => setHandoffNewEmail(e.target.value)}
                    placeholder="Enter your preferred airline email (or leave blank to keep)"
                    className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white"
                  />
                  <label className="mt-2 flex items-center gap-2 text-[11px] text-[#9E9CB5] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={handoffSyncBusinessEmail}
                      onChange={(e) => setHandoffSyncBusinessEmail(e.target.checked)}
                    />
                    <span>Also update company business contact email to match</span>
                  </label>
                </div>

                <div className="pt-2 border-t border-white/10 space-y-2">
                  <label className="block text-[11px] text-[#B4B2C8]">
                    Set Permanent Password (for signing in with your updated email)
                  </label>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <input
                      type="password"
                      value={handoffPassword}
                      onChange={(e) => setHandoffPassword(e.target.value)}
                      placeholder="New password (min 8 chars)"
                      className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white"
                    />
                    <input
                      type="password"
                      value={handoffConfirmPassword}
                      onChange={(e) => setHandoffConfirmPassword(e.target.value)}
                      placeholder="Confirm password"
                      className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white"
                    />
                  </div>
                </div>
              </NeoInset>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    void onAuthenticated();
                  }}
                  className="text-xs text-[#9E9CB5] hover:text-white"
                >
                  Keep current email &amp; open OCC
                </button>
                <LiquidGlassButton mode="emerald" type="submit" disabled={busy}>
                  <span>{busy ? 'Saving...' : 'Save & Open Command Center'}</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </LiquidGlassButton>
              </div>
            </form>
          )}

          {/* Returning Operator Password Sign In */}
          {mode === 'login' && (
            <form onSubmit={handlePasswordLogin} className="space-y-4">
              <div>
                <div className="text-xs font-medium text-white">
                  Sign In with Email &amp; Password
                </div>
                <p className="text-xs text-[#9E9CB5] mt-1">
                  For returning operators who have already set their password, or 15D Platform Controllers.
                </p>
              </div>
              <NeoInset className="space-y-3">
                <input
                  required
                  type="email"
                  value={loginEmail}
                  onChange={(e) => setLoginEmail(e.target.value)}
                  placeholder="Sign-in email address"
                  className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white"
                />
                <input
                  required
                  type="password"
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                  placeholder="Password"
                  className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white"
                />
              </NeoInset>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={() => {
                      setError(null);
                      setNotice(null);
                      setMode('reset');
                    }}
                    className="text-xs text-sky-300 hover:underline"
                  >
                    Forgot password?
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setError(null);
                      setNotice(null);
                      setMode('verify');
                    }}
                    className="text-xs text-[#9E9CB5] hover:text-white"
                  >
                    Verify email
                  </button>
                </div>
                <LiquidGlassButton mode="blue" type="submit" disabled={busy}>
                  <span>{busy ? 'Signing in...' : 'Sign In'}</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </LiquidGlassButton>
              </div>
            </form>
          )}

          {/* Verify Email */}
          {mode === 'verify' && (
            <form onSubmit={handleVerifyEmail} className="space-y-4">
              <div>
                <div className="text-xs font-medium text-white flex items-center gap-2">
                  <Mail className="w-3.5 h-3.5 text-sky-300" />
                  <span>Confirm Your Email</span>
                </div>
                <p className="text-xs text-[#9E9CB5] mt-1">
                  Enter the verification code sent to your inbox to unlock your operator workspace.
                </p>
              </div>
              <NeoInset className="space-y-3">
                <input
                  required
                  type="email"
                  value={verifyEmail}
                  onChange={(e) => setVerifyEmail(e.target.value)}
                  placeholder="Registered email address"
                  className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white"
                />
                <input
                  required
                  value={verifyToken}
                  onChange={(e) => setVerifyToken(e.target.value.toUpperCase())}
                  placeholder="Verification code (e.g. VRF-...)"
                  className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white font-mono-tabular uppercase"
                />
              </NeoInset>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleResendVerification}
                  className="text-xs text-sky-300 hover:underline"
                >
                  Resend verification email
                </button>
                <LiquidGlassButton mode="emerald" type="submit" disabled={busy}>
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>{busy ? 'Verifying...' : 'Verify & Open Workspace'}</span>
                </LiquidGlassButton>
              </div>
            </form>
          )}

          {/* Forgot / Reset Password */}
          {mode === 'reset' && (
            <div className="space-y-4">
              {resetStep === 'request' ? (
                <form onSubmit={handleForgotPassword} className="space-y-4">
                  <div>
                    <div className="text-xs font-medium text-white">Password Recovery</div>
                    <p className="text-xs text-[#9E9CB5] mt-1">
                      Enter your current sign-in email and we will send you a recovery code.
                    </p>
                  </div>
                  <NeoInset>
                    <input
                      required
                      type="email"
                      value={resetEmail}
                      onChange={(e) => setResetEmail(e.target.value)}
                      placeholder="Sign-in email address"
                      className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white"
                    />
                  </NeoInset>
                  <div className="flex items-center justify-between gap-3">
                    <button
                      type="button"
                      onClick={() => setResetStep('confirm')}
                      className="text-xs text-sky-300 hover:underline"
                    >
                      Already have a recovery code?
                    </button>
                    <LiquidGlassButton mode="amber" type="submit" disabled={busy}>
                      <span>{busy ? 'Sending...' : 'Send Recovery Email'}</span>
                    </LiquidGlassButton>
                  </div>
                </form>
              ) : (
                <form onSubmit={handleResetPassword} className="space-y-4">
                  <div>
                    <div className="text-xs font-medium text-white">Set New Password</div>
                    <p className="text-xs text-[#9E9CB5] mt-1">
                      Enter the setup or recovery code from your email and choose a new password.
                    </p>
                  </div>
                  <NeoInset className="space-y-3">
                    <input
                      required
                      value={resetToken}
                      onChange={(e) => setResetToken(e.target.value.toUpperCase())}
                      placeholder="Recovery code (e.g. RST-...)"
                      className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white font-mono-tabular uppercase"
                    />
                    <input
                      required
                      type="password"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      placeholder="New password (min 8 chars)"
                      className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white"
                    />
                  </NeoInset>
                  <div className="flex items-center justify-between gap-3">
                    <button
                      type="button"
                      onClick={() => setResetStep('request')}
                      className="text-xs text-[#9E9CB5] hover:text-white"
                    >
                      Back
                    </button>
                    <LiquidGlassButton mode="emerald" type="submit" disabled={busy}>
                      <span>{busy ? 'Updating...' : 'Save Password & Sign In'}</span>
                    </LiquidGlassButton>
                  </div>
                </form>
              )}
            </div>
          )}

          {/* First-Run Platform Admin Bootstrap (secondary button so operator paired login stays front-and-center) */}
          {mode === 'bootstrap' && authConfig.needs_bootstrap && (
            <form onSubmit={handleBootstrap} className="space-y-4">
              <div>
                <div className="text-xs font-medium text-white">
                  Claim 15D Platform Controller Account
                </div>
                <p className="text-xs text-[#9E9CB5] mt-1">
                  One-time setup for the 15D Platform team to manage compliance reviews, issue invitation codes, and publish missions.
                </p>
              </div>
              <NeoInset className="space-y-3">
                <input
                  required
                  value={bootName}
                  onChange={(e) => setBootName(e.target.value)}
                  placeholder="Controller full name"
                  className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white"
                />
                <input
                  required
                  type="email"
                  value={bootEmail}
                  onChange={(e) => setBootEmail(e.target.value)}
                  placeholder="Controller email"
                  className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white"
                />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <input
                    required
                    type="password"
                    value={bootPassword}
                    onChange={(e) => setBootPassword(e.target.value)}
                    placeholder="Password (min 8 chars)"
                    className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white"
                  />
                  <input
                    required
                    type="password"
                    value={bootConfirm}
                    onChange={(e) => setBootConfirm(e.target.value)}
                    placeholder="Confirm password"
                    className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white"
                  />
                </div>
              </NeoInset>
              <LiquidGlassButton mode="emerald" type="submit" disabled={busy}>
                <UserPlus className="w-3.5 h-3.5" />
                <span>{busy ? 'Creating account...' : 'Create Controller & Continue'}</span>
              </LiquidGlassButton>
            </form>
          )}
        </NeoCard>
      </div>
    </div>
  );
};
