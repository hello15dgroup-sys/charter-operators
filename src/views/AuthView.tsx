import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  Eye,
  EyeOff,
  KeyRound,
  Link2,
  Lock,
  MailCheck,
  Maximize2,
  Minimize2,
  MousePointerClick,
  Plane,
} from 'lucide-react';
import { LiquidGlassButton } from '../components/LiquidGlassButton';
import { NeoCard, NeoInset } from '../components/NeumorphicPrimitives';
import { ApiError, occApi, setAuthToken } from '../lib/api';
import { friendlyAccessCodeError } from '../lib/plainLanguage';
import Spline from '@splinetool/react-spline';

interface AuthViewProps {
  initialMode?: 'paired' | 'login' | 'register' | 'verify' | 'reset' | 'mfa-setup';
  initialEmail?: string;
  initialToken?: string;
  initialAccessCode?: string;
  sessionError?: string | null;
  onRetrySession?: () => Promise<void>;
  onAuthenticated: () => Promise<void>;
}

export const AuthView: React.FC<AuthViewProps> = ({
  initialMode,
  initialEmail = '',
  initialToken = '',
  initialAccessCode = '',
  sessionError = null,
  onRetrySession,
  onAuthenticated,
}) => {
  const resolvedDefaultMode: 'paired' | 'login' | 'verify' | 'reset' | 'mfa-setup' =
    initialMode === 'reset' ||
    initialMode === 'login' ||
    initialMode === 'verify' ||
    initialMode === 'mfa-setup'
      ? initialMode
      : 'paired';

  const [mode, setMode] = useState<'paired' | 'login' | 'verify' | 'reset' | 'mfa-setup'>(
    resolvedDefaultMode,
  );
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
  const [showRegPassword, setShowRegPassword] = useState(false);
  const [showRegConfirm, setShowRegConfirm] = useState(false);

  // Email Verification (via GAS Verification Mail Link or Code)
  const [verifyEmail, setVerifyEmail] = useState(initialEmail);
  const [verifyToken, setVerifyToken] = useState(initialMode === 'verify' ? initialToken : '');

  // Returning Operator: Email & Password Sign In
  const [loginEmail, setLoginEmail] = useState(initialEmail);
  const [loginPassword, setLoginPassword] = useState('');
  const [showLoginPassword, setShowLoginPassword] = useState(false);
  const [loginMfaCode, setLoginMfaCode] = useState('');
  const [mfaPrompt, setMfaPrompt] = useState(false);
  const [mfaSecret, setMfaSecret] = useState('');
  const [mfaSetupCode, setMfaSetupCode] = useState('');
  const [mfaRecoveryCodes, setMfaRecoveryCodes] = useState<string[]>([]);
  const [mfaSetupComplete, setMfaSetupComplete] = useState(false);

  // Forgot / Reset Password
  const [resetStep, setResetStep] = useState<'request' | 'confirm'>(
    initialToken && initialMode === 'reset' ? 'confirm' : 'request',
  );
  const [resetEmail, setResetEmail] = useState('');
  const [resetToken, setResetToken] = useState(initialMode === 'reset' ? initialToken : '');
  const [newPassword, setNewPassword] = useState('');
  const [showResetPassword, setShowResetPassword] = useState(false);

  // Interactive 3D Backdrop Behavioral Discovery & Feedback
  const [sceneInteracted, setSceneInteracted] = useState(false);
  const [exploreBackdrop, setExploreBackdrop] = useState(false);
  const [backdropCursor, setBackdropCursor] = useState<{
    x: number;
    y: number;
    visible: boolean;
  }>({ x: 0, y: 0, visible: false });
  const [clickRipple, setClickRipple] = useState<{
    id: number;
    x: number;
    y: number;
  } | null>(null);

  useEffect(() => {
    if (!clickRipple) return;
    const timer = window.setTimeout(() => setClickRipple(null), 600);
    return () => window.clearTimeout(timer);
  }, [clickRipple]);

  useEffect(() => {
    if (!exploreBackdrop) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setExploreBackdrop(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [exploreBackdrop]);

  useEffect(() => {
    if (initialMode === 'reset' && initialToken) {
      setMode('reset');
      setResetStep('confirm');
      setResetToken(initialToken);
    } else if (initialMode === 'verify') {
      setMode('verify');
      if (initialEmail) setVerifyEmail(initialEmail);
      if (initialToken) setVerifyToken(initialToken);
    } else if (initialMode === 'mfa-setup') {
      setMode('mfa-setup');
      setMfaSetupComplete(false);
      setMfaSetupCode('');
      setMfaRecoveryCodes([]);
    } else if (initialAccessCode || initialEmail) {
      setMode('paired');
      if (initialAccessCode) setPairedCode(initialAccessCode);
      if (initialEmail) setPairedEmail(initialEmail);
    }
  }, [initialMode, initialEmail, initialToken, initialAccessCode]);

  useEffect(() => {
    if (mode === 'mfa-setup' && !mfaSecret && !mfaSetupComplete) {
      let cancelled = false;
      (async () => {
        setBusy(true);
        setError(null);
        try {
          const enrollment = await occApi.beginMfaEnrollment();
          if (!cancelled) {
            setMfaSecret(enrollment.secret);
            setNotice(
              'Configure your authenticator app below to complete account protection and unlock the OCC.',
            );
          }
        } catch (err) {
          if (!cancelled) {
            setAuthToken(null);
            setError(
              err instanceof ApiError
                ? err.message
                : 'Authenticator setup could not be started. Please sign in again.',
            );
          }
        } finally {
          if (!cancelled) setBusy(false);
        }
      })();
      return () => {
        cancelled = true;
      };
    }
  }, [mode, mfaSecret, mfaSetupComplete]);

  async function handleValidateAndExpandReg() {
    setShowFullRegForm(false);
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const validation = await occApi.validateAccessCode(pairedCode.trim(), pairedEmail.trim());
      if (validation.existing_workspace) {
        setShowFullRegForm(false);
        setLoginEmail(pairedEmail.trim());
        setMode('login');
        setNotice(
          `An operator workspace already exists for ${pairedEmail.trim()}. Sign in with your password below (or use Verify Email if you still need to confirm your 6-digit code).`,
        );
        return;
      }
      setNotice('Access code validated. Complete your operator profile and set your password below.');
      if (validation.operator_name) {
        setRegCompany(validation.operator_name);
      }
      setShowFullRegForm(true);
    } catch (err) {
      setShowFullRegForm(false);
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
    if (regPassword.length < 12) {
      setError('Please choose a password with at least 12 characters.');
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
      setVerifyToken('');
      setLoginEmail(res.email);
      setLoginPassword('');
      setLoginMfaCode('');
      setMfaPrompt(false);
      setShowFullRegForm(false);

      if (res.verification_required) {
        setMode('verify');
        if (res.email_dispatched === false) {
          setNotice(
            `Your operator account for ${res.email} was created, waiting for email verification.`,
          );
          setError(
            res.mail_error ||
              'The verification email could not be delivered yet. Click Resend verification email or check your mail engine configuration.',
          );
        } else {
          setNotice(
            `Your operator account is created. A 6-digit verification code has been sent to ${res.email} (expires in 1 hour). Enter it below to activate sign-in.`,
          );
        }
      } else {
        setMode('login');
        setNotice(
          'Your operator account is ready. Sign in with your email and new password. You will be asked to configure your authenticator before accessing the OCC.',
        );
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === 'EMAIL_VERIFICATION_PENDING') {
        setVerifyEmail(pairedEmail.trim());
        setVerifyToken('');
        setShowFullRegForm(false);
        setMode('verify');
        setNotice(err.message);
      } else {
        setError(err instanceof ApiError ? err.message : 'Registration could not be completed.');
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
      const res = await occApi.verifyEmail(verifyEmail.trim(), verifyToken.trim());
      if (res.mfa_enrollment_required) {
        try {
          const enrollment = await occApi.beginMfaEnrollment();
          setMfaSecret(enrollment.secret);
          setMfaSetupCode('');
          setMfaRecoveryCodes([]);
          setMfaSetupComplete(false);
          setMode('mfa-setup');
          setNotice(
            'Your email address is verified. Configure an authenticator app now to unlock the OCC.',
          );
          return;
        } catch (mfaErr) {
          setAuthToken(null);
          setLoginEmail(verifyEmail.trim());
          setMode('login');
          setNotice('Your email address is verified.');
          setError(
            mfaErr instanceof ApiError
              ? mfaErr.message
              : 'Please sign in below to finish authenticator setup.',
          );
          return;
        }
      }
      await onAuthenticated();
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : 'Verification code is invalid or expired.',
      );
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
    setNotice(null);
    setBusy(true);
    try {
      const res = await occApi.resendVerification(verifyEmail.trim());
      setNotice(
        res.mail_dispatched
          ? `Verification email sent to ${verifyEmail.trim()}. Check your inbox (and spam folder) for the 6-digit code.`
          : `If an unverified operator account matches ${verifyEmail.trim()}, a new 6-digit code has been sent. Already verified? Switch to Password Sign In.`,
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not resend verification email.');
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
      const result = await occApi.login(
        loginEmail.trim(),
        loginPassword,
        mfaPrompt ? loginMfaCode.trim() : undefined,
      );
      if (result.mfa_enrollment_required) {
        try {
          const enrollment = await occApi.beginMfaEnrollment();
          setMfaSecret(enrollment.secret);
          setMfaSetupCode('');
          setMfaRecoveryCodes([]);
          setMfaSetupComplete(false);
          setMode('mfa-setup');
          setNotice(
            'Your password is accepted. Configure an authenticator now; OCC access remains locked until setup is confirmed.',
          );
          return;
        } catch (mfaErr) {
          setAuthToken(null);
          setError(
            mfaErr instanceof ApiError
              ? mfaErr.message
              : 'Could not start authenticator enrollment.',
          );
          return;
        }
      }
      await onAuthenticated();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'MFA_REQUIRED') {
        setMfaPrompt(true);
        setNotice('Two-step verification is enabled. Enter the six-digit code from your authenticator app or a recovery code.');
      } else if (err instanceof ApiError && err.code === 'EMAIL_VERIFICATION_REQUIRED') {
        setVerifyEmail(loginEmail.trim());
        setVerifyToken('');
        setMode('verify');
        setNotice(
          'Your email address has not been verified yet. Enter the verification code sent to your email or resend a new verification email below.',
        );
      } else {
        setError(err instanceof ApiError ? err.message : 'Could not sign in right now.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmMfaEnrollment(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    if (!/^\d{6}$/.test(mfaSetupCode.trim())) {
      setError('Enter the current six-digit code from your authenticator app.');
      return;
    }
    setBusy(true);
    try {
      const result = await occApi.confirmMfaEnrollment(mfaSetupCode.trim());
      setMfaRecoveryCodes(result.recovery_codes || []);
      setMfaSetupComplete(true);
      setNotice('Authenticator confirmed. Save your recovery codes before continuing.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Authenticator setup could not be confirmed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleContinueAfterMfa() {
    setBusy(true);
    try {
      await onAuthenticated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'MFA is enabled, but OCC could not be opened. Sign in again.');
      setMode('login');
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
    if (newPassword.length < 12) {
      setError('New password must be at least 12 characters.');
      return;
    }
    setBusy(true);
    try {
      await occApi.resetPassword(resetToken.trim(), newPassword);
      setNewPassword('');
      setResetToken('');
      setNotice('Your password has been updated. Sign in below using your email and new password.');
      setMode('login');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reset password.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#09090D] text-[#F8FAFC] flex flex-col items-center justify-center p-4 sm:p-6 relative overflow-hidden">
      <div
        className="absolute inset-0 z-0 opacity-80 pointer-events-auto cursor-pointer [&>canvas]:w-full [&>canvas]:h-full [&>canvas]:object-cover"
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          setBackdropCursor({
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
            visible: true,
          });
        }}
        onPointerLeave={() =>
          setBackdropCursor((prev) => (prev.visible ? { ...prev, visible: false } : prev))
        }
        onPointerDown={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          setSceneInteracted(true);
          setClickRipple({
            id: Date.now(),
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        }}
      >
        <Spline
          scene="https://prod.spline.design/jQTFlA6EwlK0ekLp/scene.splinecode"
          onLoad={(splineApp) => {
            (window as any).__splineApp = splineApp;
          }}
        />
      </div>

      {/* Subtle hover reticle & click ripple confirming backdrop interactivity */}
      {!sceneInteracted && backdropCursor.visible && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute z-[5] -translate-x-1/2 -translate-y-1/2 hidden sm:flex items-center gap-2 transition-opacity duration-150 motion-reduce:hidden"
          style={{ left: backdropCursor.x, top: backdropCursor.y }}
        >
          <span className="w-7 h-7 rounded-full border border-sky-300/65 bg-sky-400/10 flex items-center justify-center shadow-[0_0_16px_rgba(56,189,248,0.28)]">
            <span className="w-1.5 h-1.5 rounded-full bg-sky-200" />
          </span>
          <span className="text-[11px] font-medium text-sky-100 bg-[#0B0C12]/80 backdrop-blur-sm border border-white/10 rounded-lg px-2 py-0.5 whitespace-nowrap">
            Click 3D scene
          </span>
        </div>
      )}

      {clickRipple && (
        <span
          key={clickRipple.id}
          aria-hidden="true"
          className="pointer-events-none absolute z-[5] w-12 h-12 rounded-full border border-sky-300/80 bg-sky-300/10 occ-scene-ripple"
          style={{ left: clickRipple.x, top: clickRipple.y }}
        />
      )}

      {sessionError && onRetrySession && (
        <div className="w-full max-w-xl relative z-20 mb-4">
          <NeoCard className="space-y-3 border border-rose-400/20 bg-[#151018]/95 p-4">
            <div className="text-[11px] font-semibold tracking-wide text-rose-200">
              SESSION ACTIVE — PROFILE SYNC INTERRUPTED
            </div>
            <p className="text-xs leading-relaxed text-[#C8C3D3]">{sessionError}</p>
            <div className="flex items-center justify-between gap-3">
              <span className="text-[10px] text-[#817C90]">
                Your authenticated session has been preserved.
              </span>
              <LiquidGlassButton
                mode="blue"
                size="sm"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError(null);
                  try {
                    await onRetrySession();
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <ArrowRight className="w-3.5 h-3.5" />
                <span>Retry profile access</span>
              </LiquidGlassButton>
            </div>
          </NeoCard>
        </div>
      )}
      <div
        className={`w-full max-w-xl space-y-5 relative z-10 pointer-events-none transition-all duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] ${
          exploreBackdrop ? 'opacity-0 scale-95' : 'opacity-100 scale-100'
        }`}
      >
        <div
          onPointerEnter={() =>
            setBackdropCursor((prev) => (prev.visible ? { ...prev, visible: false } : prev))
          }
          className={`flex items-center justify-between gap-4 ${
            exploreBackdrop ? 'pointer-events-none' : 'pointer-events-auto'
          }`}
        >
          <div className="flex items-center gap-3">
            <span className="w-5 h-1 rounded-full silver-beam-bar" />
            <div>
              <h1 className="font-display-syncopate text-base sm:text-lg text-white">
                15D WINGS™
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

        <div
          onPointerEnter={() =>
            setBackdropCursor((prev) => (prev.visible ? { ...prev, visible: false } : prev))
          }
          className={exploreBackdrop ? 'pointer-events-none' : 'pointer-events-auto'}
        >
          <NeoCard className="space-y-5">
          {/* Primary Navigation Tabs (Hidden during Step 2 MFA Setup) */}
          {mode !== 'mfa-setup' && (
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

                <LiquidGlassButton
                  mode={mode === 'verify' ? 'blue' : 'locked'}
                  size="xs"
                  onClick={() => {
                    setError(null);
                    setNotice(null);
                    setMode('verify');
                  }}
                >
                  <MailCheck className="w-3.5 h-3.5" />
                  <span>Verify Email</span>
                </LiquidGlassButton>
              </div>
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
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleValidateAndExpandReg();
              }}
              className="space-y-4"
            >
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
                  Enter the email address paired with your one-time onboarding access code. Once validated, you will complete your operator profile and set your permanent password.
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
                <LiquidGlassButton mode="blue" type="submit" disabled={busy}>
                  <span>{busy ? 'Verifying Code...' : 'Verify Code & Continue'}</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </LiquidGlassButton>
              </div>
            </form>
          )}

          {/* Expanded Company Registration with Paired Code */}
          {mode === 'paired' && showFullRegForm && (
            <form onSubmit={handleFullRegister} className="space-y-4">
              <div>
                <div className="text-xs font-medium text-white">
                  Set Up Your Operator Account
                </div>
                <p className="text-xs text-[#9E9CB5] mt-1">
                  Access code accepted for <span className="text-sky-300">{pairedEmail}</span>. Complete your operator profile and set your permanent sign-in password.
                </p>
              </div>
              <NeoInset className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <input
                    required
                    readOnly
                    value={regCompany}
                    placeholder="Registered company name"
                    className="w-full bg-black/40 border border-white/10 rounded-xl px-3.5 py-2.5 text-xs text-slate-300 cursor-not-allowed select-none"
                    title="Official registered company name from database (read-only)"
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
                  <div className="relative">
                    <input
                      required
                      type={showRegPassword ? 'text' : 'password'}
                      value={regPassword}
                      onChange={(e) => setRegPassword(e.target.value)}
                      placeholder="Password (min 12 chars)"
                      autoComplete="new-password"
                      className="w-full bg-[#09090D] border border-white/15 rounded-xl pl-3.5 pr-10 py-2.5 text-xs text-white"
                    />
                    <button
                      type="button"
                      aria-label={showRegPassword ? 'Hide password' : 'Show password'}
                      onClick={() => setShowRegPassword((v) => !v)}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-[#9E9CB5] hover:text-white"
                    >
                      {showRegPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                  <div className="relative">
                    <input
                      required
                      type={showRegConfirm ? 'text' : 'password'}
                      value={regConfirm}
                      onChange={(e) => setRegConfirm(e.target.value)}
                      placeholder="Confirm password"
                      autoComplete="new-password"
                      className="w-full bg-[#09090D] border border-white/15 rounded-xl pl-3.5 pr-10 py-2.5 text-xs text-white"
                    />
                    <button
                      type="button"
                      aria-label={showRegConfirm ? 'Hide password' : 'Show password'}
                      onClick={() => setShowRegConfirm((v) => !v)}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-[#9E9CB5] hover:text-white"
                    >
                      {showRegConfirm ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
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

          {/* Email Ownership Verification Modal/View */}
          {mode === 'verify' && (
            <form onSubmit={handleVerifyEmail} className="space-y-4">
              <div>
                <div className="text-xs font-medium text-white">Verify Your Email Address</div>
                <p className="text-xs text-[#9E9CB5] mt-1">
                  Enter your operator email and the 6-digit verification code sent by 15D Wings™ Mailer (expires in 1 hour).
                </p>
              </div>
              <NeoInset className="space-y-3">
                <input
                  required
                  type="email"
                  value={verifyEmail}
                  onChange={(e) => setVerifyEmail(e.target.value)}
                  placeholder="Registered operator email address"
                  className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-xs text-white"
                />
                <input
                  required
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={verifyToken}
                  onChange={(e) => setVerifyToken(e.target.value.replace(/\s+/g, ''))}
                  placeholder="6-digit verification code from email"
                  className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-sm tracking-widest text-white font-mono-tabular"
                />
              </NeoInset>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() => void handleResendVerification()}
                  disabled={busy}
                  className="text-xs text-sky-300 hover:underline disabled:opacity-50"
                >
                  Resend verification email
                </button>
                <LiquidGlassButton mode="emerald" type="submit" disabled={busy}>
                  <span>{busy ? 'Verifying...' : 'Verify & Continue'}</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </LiquidGlassButton>
              </div>
            </form>
          )}

          {/* STEP 2 (AFTER EMAIL VERIFY / PASSWORD SIGN IN): Authenticator MFA Setup */}
          {mode === 'mfa-setup' && (
            <div className="space-y-4">
              <div>
                <div className="text-xs font-medium text-white">Secure Your OCC Account</div>
                <p className="text-xs text-[#9E9CB5] mt-1">
                  Add this account to Google Authenticator, Microsoft Authenticator, 1Password, or another TOTP authenticator. OCC access stays restricted until the six-digit code is confirmed.
                </p>
              </div>
              {!mfaSetupComplete ? (
                <form onSubmit={handleConfirmMfaEnrollment} className="space-y-4">
                  <NeoInset className="space-y-2">
                    <div className="text-[11px] text-[#9E9CB5]">Manual authenticator setup key</div>
                    <div className="font-mono-tabular text-sm text-sky-300 break-all select-all">
                      {mfaSecret || (busy ? 'Generating authenticator key...' : 'Unavailable')}
                    </div>
                    <div className="text-[10px] text-[#9E9CB5]">
                      In your authenticator app, add a time-based one-time password account and enter this key.
                    </div>
                  </NeoInset>
                  <NeoInset>
                    <label className="block text-[11px] text-[#B4B2C8] mb-1">
                      Six-digit authenticator code
                    </label>
                    <input
                      required
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      value={mfaSetupCode}
                      onChange={(e) => setMfaSetupCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      placeholder="000000"
                      className="w-full bg-[#09090D] border border-sky-400/30 rounded-xl px-3.5 py-2.5 text-xs text-white font-mono-tabular"
                    />
                  </NeoInset>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <button
                      type="button"
                      onClick={() => {
                        setAuthToken(null);
                        setMfaSecret('');
                        setMfaSetupCode('');
                        setError(null);
                        setNotice(null);
                        setMode('login');
                      }}
                      className="text-xs text-[#9E9CB5] hover:text-white"
                    >
                      Back to sign in
                    </button>
                    <LiquidGlassButton mode="blue" type="submit" disabled={busy || !mfaSecret}>
                      <span>{busy ? 'Confirming...' : 'Confirm Authenticator'}</span>
                      <ArrowRight className="w-3.5 h-3.5" />
                    </LiquidGlassButton>
                  </div>
                </form>
              ) : (
                <div className="space-y-3">
                  <NeoInset className="space-y-2">
                    <div className="text-xs font-medium text-emerald-300">Authenticator enabled</div>
                    <p className="text-[11px] text-[#B4B2C8]">
                      Store these one-time recovery codes somewhere secure. Each code can only be used once.
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      {mfaRecoveryCodes.map((code) => (
                        <div
                          key={code}
                          className="rounded-lg bg-black/30 px-2 py-2 text-center font-mono-tabular text-xs text-white"
                        >
                          {code}
                        </div>
                      ))}
                    </div>
                  </NeoInset>
                  <div className="flex justify-end">
                    <LiquidGlassButton mode="emerald" onClick={handleContinueAfterMfa} disabled={busy}>
                      <span>{busy ? 'Opening OCC...' : 'I Have Saved My Codes — Continue'}</span>
                      <ArrowRight className="w-3.5 h-3.5" />
                    </LiquidGlassButton>
                  </div>
                </div>
              )}
            </div>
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
                <div className="relative">
                  <input
                    required
                    type={showLoginPassword ? 'text' : 'password'}
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                    placeholder="Password"
                    autoComplete="current-password"
                    className="w-full bg-[#09090D] border border-white/15 rounded-xl pl-3.5 pr-10 py-2.5 text-xs text-white"
                  />
                  <button
                    type="button"
                    aria-label={showLoginPassword ? 'Hide password' : 'Show password'}
                    onClick={() => setShowLoginPassword((v) => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-[#9E9CB5] hover:text-white"
                  >
                    {showLoginPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                {mfaPrompt && (
                  <input
                    required
                    inputMode="text"
                    autoComplete="one-time-code"
                    value={loginMfaCode}
                    onChange={(e) =>
                      setLoginMfaCode(e.target.value.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 24))
                    }
                    placeholder="6-digit authenticator code or recovery code"
                    className="w-full bg-[#09090D] border border-sky-400/30 rounded-xl px-3.5 py-2.5 text-xs text-white font-mono-tabular"
                  />
                )}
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
                      setVerifyEmail(loginEmail);
                      setMode('verify');
                    }}
                    className="text-xs text-[#B4B2C8] hover:text-white hover:underline"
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
                      Enter the 8-digit recovery code sent to your email (expires in 1 hour) and choose a new password (min 12 characters).
                    </p>
                  </div>
                  <NeoInset className="space-y-3">
                    <input
                      required
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      value={resetToken}
                      onChange={(e) => setResetToken(e.target.value.replace(/\s+/g, ''))}
                      placeholder="8-digit recovery code from email"
                      className="w-full bg-[#09090D] border border-white/15 rounded-xl px-3.5 py-2.5 text-sm tracking-widest text-white font-mono-tabular"
                    />
                    <div className="relative">
                      <input
                        required
                        type={showResetPassword ? 'text' : 'password'}
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        placeholder="New password (min 12 chars)"
                        autoComplete="new-password"
                        className="w-full bg-[#09090D] border border-white/15 rounded-xl pl-3.5 pr-10 py-2.5 text-xs text-white"
                      />
                      <button
                        type="button"
                        aria-label={showResetPassword ? 'Hide password' : 'Show password'}
                        onClick={() => setShowResetPassword((v) => !v)}
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-[#9E9CB5] hover:text-white"
                      >
                        {showResetPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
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
                      <span>{busy ? 'Updating...' : 'Save New Password'}</span>
                    </LiquidGlassButton>
                  </div>
                </form>
              )}
            </div>
          )}
          </NeoCard>
        </div>

        <footer
          onPointerEnter={() =>
            setBackdropCursor((prev) => (prev.visible ? { ...prev, visible: false } : prev))
          }
          className={`rounded-2xl bg-[#0B0C12]/75 backdrop-blur-md border border-white/10 px-4 py-3.5 flex flex-col sm:flex-row items-center justify-between gap-3 ${
            exploreBackdrop ? 'pointer-events-none' : 'pointer-events-auto'
          }`}
        >
          <p className="font-display-syncopate text-[10px] text-[#B4B2C8] text-center sm:text-left leading-relaxed">
            <span className="text-white">15D Wings™</span> is a brand product of{' '}
            <span className="text-[#E2E8F0]">Sky Party Limited</span>{' '}
            <span className="text-[#9E9CB5]">(RC8997727)</span>
          </p>

          <div className="flex items-center gap-3 shrink-0">
            {/* ICAO Emblem */}
            <div
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-white/[0.04] border border-white/10 text-[#E2E8F0]"
              title="International Civil Aviation Organization (ICAO)"
            >
              <svg
                viewBox="0 0 44 24"
                className="w-7 h-4 text-sky-300 shrink-0"
                fill="none"
                role="img"
                aria-label="ICAO logo"
              >
                {/* Left & Right Aviation Wings */}
                <path
                  d="M2 8.5L13 11.5L14 13.5L4.5 11.5L2 8.5ZM3 12.5L13 14.2L13.6 15.8L6 14.5L3 12.5Z"
                  fill="currentColor"
                  fillOpacity="0.85"
                />
                <path
                  d="M42 8.5L31 11.5L30 13.5L39.5 11.5L42 8.5ZM41 12.5L31 14.2L30.4 15.8L38 14.5L41 12.5Z"
                  fill="currentColor"
                  fillOpacity="0.85"
                />
                {/* Globe */}
                <circle cx="22" cy="12" r="7.5" stroke="currentColor" strokeWidth="1.4" />
                <ellipse cx="22" cy="12" rx="3.6" ry="7.5" stroke="currentColor" strokeWidth="1.1" />
                <path d="M14.8 12H29.2M16 8.5H28M16 15.5H28" stroke="currentColor" strokeWidth="1" />
              </svg>
              <span className="font-display-syncopate text-[10px] tracking-wider text-white">
                ICAO
              </span>
            </div>

            {/* IATA Emblem */}
            <div
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-white/[0.04] border border-white/10 text-[#E2E8F0]"
              title="International Air Transport Association (IATA)"
            >
              <svg
                viewBox="0 0 28 24"
                className="w-5 h-4 text-sky-300 shrink-0"
                fill="none"
                role="img"
                aria-label="IATA logo"
              >
                <circle cx="14" cy="12" r="8.2" stroke="currentColor" strokeWidth="1.4" />
                <path
                  d="M7 9.5H21M5.8 12H22.2M7 14.5H21"
                  stroke="currentColor"
                  strokeWidth="1.2"
                  strokeLinecap="round"
                />
                <path
                  d="M14 3.8C16.8 6.4 16.8 17.6 14 20.2C11.2 17.6 11.2 6.4 14 3.8Z"
                  stroke="currentColor"
                  strokeWidth="1.1"
                />
              </svg>
              <span className="font-display-syncopate text-[10px] tracking-wider text-white">
                IATA
              </span>
            </div>
          </div>
        </footer>
      </div>

      {/* Behavioral Discovery Cue & Full-Scene Interaction Toggle */}
      <div
        onPointerEnter={() =>
          setBackdropCursor((prev) => (prev.visible ? { ...prev, visible: false } : prev))
        }
        className="mt-4 sm:mt-0 sm:fixed sm:bottom-5 sm:right-5 z-20 pointer-events-auto flex items-center gap-2.5 rounded-2xl bg-[#0B0C12]/85 backdrop-blur-md border border-sky-400/25 px-3.5 py-2 shadow-[0_12px_30px_rgba(0,0,0,0.6)]"
      >
        <MousePointerClick className="w-4 h-4 text-sky-300 shrink-0" />
        <div className="text-[11px] text-[#E2E8F0] whitespace-nowrap">
          {exploreBackdrop
            ? 'Click or drag anywhere on the 3D scene'
            : sceneInteracted
              ? '3D backdrop active · Click or drag'
              : 'Try clicking the 3D backdrop'}
        </div>
        <button
          type="button"
          onClick={() => {
            setSceneInteracted(true);
            setExploreBackdrop((prev) => !prev);
          }}
          className="ml-1 inline-flex items-center gap-1.5 rounded-xl border border-sky-400/35 bg-sky-400/15 hover:bg-sky-400/25 text-sky-100 px-3 py-1.5 text-[11px] font-medium whitespace-nowrap shrink-0 min-h-[36px] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
        >
          {exploreBackdrop ? (
            <>
              <Minimize2 className="w-3.5 h-3.5" />
              <span>Back to Sign In</span>
            </>
          ) : (
            <>
              <Maximize2 className="w-3.5 h-3.5" />
              <span>Explore 3D</span>
            </>
          )}
        </button>
      </div>
    </div>
  );
};
