import React from 'react';
import type { GlassMode } from '../types/occ';

export function statusToGlassMode(status: string | undefined | null, locked?: boolean): GlassMode {
  if (locked) return 'locked';
  const s = (status || '').toUpperCase();
  if (
    [
      'ACCEPTED',
      'VERIFIED',
      'ISSUED',
      'SETTLED',
      'ACTIVE',
      'ELIGIBLE',
      'AVIATION_COMPLIANT',
      'FINANCIAL_READY',
      'MAINTENANCE_READY',
      'CONCLUDED',
      'QUALIFIED',
      'HOT_READY',
      'COMPLETED',
      'NORMAL',
    ].some((k) => s.includes(k))
  ) {
    return 'emerald';
  }
  if (
    [
      'SUBMITTED',
      'UNDER_REVIEW',
      'PROVIDER_REVIEW',
      'RESUBMITTED',
      'QUOTED',
      'RESERVED',
      'VALIDATING',
      'PROCESSING',
      'SETTLEMENT_PENDING',
      'PENDING_RELEASE',
      'VERIFICATION_PENDING',
      'DVA_PENDING',
      'PREPARING',
      'REPLACEMENT_IN_PROGRESS',
    ].some((k) => s.includes(k))
  ) {
    return 'violet';
  }
  if (
    [
      'REQUIRES_RESUBMISSION',
      'RECONCILIATION_REQUIRED',
      'UNKNOWN_PROVIDER_OUTCOME',
      'ADDITIONAL_INFORMATION_REQUIRED',
      'HOLD_AND_VERIFY',
      'RECOVERY_REQUESTED',
      'AT_RISK',
      'PENDING',
      'OPEN',
      'AWAITING_OPERATOR_RESPONSE',
      'UNVERIFIED',
      'ONBOARDING',
      'ACTION_REQUIRED',
      'PENDING_ACTIVE_MISSIONS',
      'PENDING_FINANCIAL_CLOSURE',
      'DELAYED',
    ].some((k) => s.includes(k))
  ) {
    return 'amber';
  }
  if (
    [
      'REJECTED',
      'EXPIRED',
      'SUSPENDED',
      'RESTRICTED',
      'FAILED',
      'DECLINED',
      'CANCELLED',
      'AOG_DEFECT',
      'NOT_ELIGIBLE',
      'BLOCKED_KYC',
      'CLOSED',
      'UNAVAILABLE',
    ].some((k) => s.includes(k))
  ) {
    return 'crimson';
  }
  return 'blue';
}

interface LiquidGlassButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  mode?: GlassMode;
  statusContext?: string;
  size?: 'xs' | 'sm' | 'md';
  children: React.ReactNode;
}

export const LiquidGlassButton: React.FC<LiquidGlassButtonProps> = ({
  mode,
  statusContext,
  size = 'sm',
  disabled,
  className = '',
  children,
  ...rest
}) => {
  const resolvedMode: GlassMode =
    disabled && !mode
      ? 'locked'
      : mode
      ? disabled
        ? 'locked'
        : mode
      : statusToGlassMode(statusContext, disabled);

  const sizeClasses =
    size === 'xs'
      ? 'px-3 py-1.5 text-[11px]'
      : size === 'md'
      ? 'px-5 py-2.5 text-xs'
      : 'px-4 py-2 text-xs';

  return (
    <button
      disabled={disabled}
      className={`liquid-glass-pill lg-mode-${resolvedMode} ${sizeClasses} inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/80 ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
};
