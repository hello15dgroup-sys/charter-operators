import React from 'react';
import { RefreshCw } from 'lucide-react';
import { humanizeStatus } from '../lib/plainLanguage';
import type { GlassMode } from '../types/occ';

export const NeoCard: React.FC<{
  children: React.ReactNode;
  className?: string;
}> = ({ children, className = '' }) => (
  <div className={`neo-card p-6 ${className}`}>{children}</div>
);

export const NeoInset: React.FC<{
  children: React.ReactNode;
  className?: string;
}> = ({ children, className = '' }) => (
  <div className={`neo-inset rounded-2xl p-4 ${className}`}>{children}</div>
);

const MODE_TEXT_COLORS: Record<GlassMode, string> = {
  blue: 'text-sky-300',
  violet: 'text-sky-300',
  emerald: 'text-emerald-300',
  amber: 'text-amber-300',
  crimson: 'text-red-300',
  locked: 'text-slate-400',
};

const MODE_DOT_COLORS: Record<GlassMode, string> = {
  blue: 'bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.65)]',
  violet: 'bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.65)]',
  emerald: 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.65)]',
  amber: 'bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.65)]',
  crimson: 'bg-red-400 shadow-[0_0_8px_rgba(248,113,113,0.65)]',
  locked: 'bg-slate-500',
};

export const AuthoritativeStateText: React.FC<{
  status: string;
  label?: string;
}> = ({ status, label }) => {
  const { label: humanLabel, mode } = humanizeStatus(status);
  return (
    <span className={`inline-flex items-center gap-2 text-xs font-medium ${MODE_TEXT_COLORS[mode]}`}>
      <span className={`w-2 h-2 rounded-full shrink-0 ${MODE_DOT_COLORS[mode]}`} aria-hidden="true" />
      <span>
        {label ? `${label}: ` : ''}
        {humanLabel}
      </span>
    </span>
  );
};

interface ReadinessRotaryGaugeProps {
  percentage: number;
  standing: string;
  aviationStatus: string;
  ormEligibility: string;
  financialStatus: string;
  readyAircraftCount: number;
  totalAircraftCount: number;
  telemetrySeries: number[];
  onRefresh: () => void;
  refreshing?: boolean;
}

export const ReadinessRotaryGauge: React.FC<ReadinessRotaryGaugeProps> = ({
  percentage,
  standing,
  aviationStatus,
  ormEligibility,
  financialStatus,
  readyAircraftCount,
  totalAircraftCount,
  onRefresh,
  refreshing,
}) => {
  const circumference = 515;
  const clamped = Math.max(0, Math.min(100, percentage));
  const dashOffset = circumference - (circumference * clamped) / 100;
  const eligibilityHuman = humanizeStatus(ormEligibility);
  const aviationHuman = humanizeStatus(aviationStatus);

  return (
    <NeoCard className="flex flex-col justify-between h-full">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="text-[11px] text-[#9E9CB5] uppercase tracking-widest">
            Operational Readiness
          </div>
          <div className="pt-0.5">
            <AuthoritativeStateText label="Account" status={standing} />
          </div>
          <div className="text-xs text-[#9E9CB5]">
            Aviation operations: <span className="text-slate-200">{aviationHuman.label}</span>
          </div>
        </div>

        <button
          type="button"
          onClick={onRefresh}
          title="Refresh latest status"
          className="w-10 h-10 rounded-full neo-icon-btn flex items-center justify-center text-sky-300 shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300"
        >
          <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {/* Circular Obsidian Neumorphic Gauge */}
      <div className="my-5 flex items-center justify-center">
        <div className="relative w-44 h-44 rounded-full neo-inset flex items-center justify-center">
          <svg viewBox="0 0 200 200" className="w-full h-full -rotate-90">
            <defs>
              <linearGradient id="occGaugeGrad" x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stopColor="#38BDF8" />
                <stop offset="55%" stopColor="#F8FAFC" />
                <stop offset="100%" stopColor="#34D399" />
              </linearGradient>
            </defs>
            <circle
              cx="100"
              cy="100"
              r="82"
              fill="none"
              stroke="rgba(255,255,255,0.08)"
              strokeWidth="7"
            />
            <circle
              cx="100"
              cy="100"
              r="82"
              fill="none"
              stroke="url(#occGaugeGrad)"
              strokeWidth="7"
              strokeLinecap="round"
              strokeDasharray={circumference}
              strokeDashoffset={dashOffset}
              style={{ transition: 'stroke-dashoffset 400ms cubic-bezier(0.16, 1, 0.3, 1)' }}
            />
          </svg>
          <div className="absolute w-30 h-30 rounded-full neo-card flex flex-col items-center justify-center text-center px-2">
            <span className="font-mono-tabular text-2xl font-medium text-white">
              {clamped}%
            </span>
            <span className={`text-[10px] mt-1 leading-tight ${MODE_TEXT_COLORS[eligibilityHuman.mode]}`}>
              {ormEligibility === 'ELIGIBLE' ? 'Ready for missions' : 'Setup incomplete'}
            </span>
          </div>
        </div>
      </div>

      {/* Authoritative Readiness Breakdown Row */}
      <div className="flex flex-wrap items-center justify-between gap-4 pt-4 text-xs border-t border-white/10">
        <div>
          <div className="text-[#9E9CB5] text-[11px]">Cleared Fleet</div>
          <div className="font-mono-tabular text-white mt-0.5">
            {readyAircraftCount} of {totalAircraftCount} aircraft ready
          </div>
        </div>
        <div>
          <div className="text-[#9E9CB5] text-[11px]">Financial Verification</div>
          <div className="mt-0.5">
            <AuthoritativeStateText status={financialStatus} />
          </div>
        </div>
      </div>
    </NeoCard>
  );
};
