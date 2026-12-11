import React from 'react';
import { KeyRound, Shield, X } from 'lucide-react';
import { getDisplayCompanyName, humanizeRole } from '../lib/plainLanguage';
import type { SandboxPersona } from '../types/occ';
import { LiquidGlassButton } from './LiquidGlassButton';
import { AuthoritativeStateText, NeoCard, NeoInset } from './NeumorphicPrimitives';

interface TenantSwitcherModalProps {
  open: boolean;
  personas: SandboxPersona[];
  activeUserId: string;
  onSelectPersona: (userId: string) => Promise<void>;
  onOpenOnboarding: () => void;
  onClose: () => void;
}

export const TenantSwitcherModal: React.FC<TenantSwitcherModalProps> = ({
  open,
  personas,
  activeUserId,
  onSelectPersona,
  onOpenOnboarding,
  onClose,
}) => {
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
      <NeoCard className="max-w-xl w-full space-y-4">
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <Shield className="w-4 h-4 text-sky-300" />
            <h2 className="font-display-syncopate text-sm text-white">
              Switch Company Workspace
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="w-9 h-9 rounded-full neo-icon-btn flex items-center justify-center text-slate-300"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-xs text-[#B4B2C8]">
          Each airline operator sees only its own company records, fleet, missions, and finances. Actions adjust automatically based on your team role.
        </p>

        <div className="space-y-2.5 max-h-80 overflow-y-auto pr-1">
          {personas.map((p) => {
            const isCurrent = p.user_id === activeUserId;
            return (
              <NeoInset
                key={`${p.user_id}-${p.organisation_id}`}
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div>
                  <div className="text-xs font-medium text-white">
                    {getDisplayCompanyName(p.organisation_name)} · {p.full_name}
                  </div>
                  <div className="text-[11px] text-[#9E9CB5] mt-0.5 flex flex-wrap items-center gap-2">
                    <span>{p.email}</span>
                    <span>·</span>
                    <span className="text-sky-300">{humanizeRole(p.role)}</span>
                    <span>·</span>
                    <AuthoritativeStateText status={p.standing} />
                  </div>
                </div>
                <LiquidGlassButton
                  mode={isCurrent ? 'emerald' : 'blue'}
                  size="xs"
                  disabled={isCurrent}
                  onClick={async () => {
                    await onSelectPersona(p.user_id);
                    onClose();
                  }}
                >
                  {isCurrent ? 'Current session' : 'Enter workspace'}
                </LiquidGlassButton>
              </NeoInset>
            );
          })}
        </div>

        <div className="pt-3 border-t border-white/10 flex flex-wrap items-center justify-between gap-3">
          <span className="text-xs text-[#9E9CB5]">Have a new 15D Wings™ access code?</span>
          <LiquidGlassButton
            mode="amber"
            size="xs"
            onClick={() => {
              onClose();
              onOpenOnboarding();
            }}
          >
            <KeyRound className="w-3.5 h-3.5" />
            <span>Register with Access Code</span>
          </LiquidGlassButton>
        </div>
      </NeoCard>
    </div>
  );
};
