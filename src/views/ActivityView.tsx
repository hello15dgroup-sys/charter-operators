import React from 'react';
import { Activity, Bell, Check } from 'lucide-react';
import { LiquidGlassButton } from '../components/LiquidGlassButton';
import {
  AuthoritativeStateText,
  NeoCard,
  NeoInset,
} from '../components/NeumorphicPrimitives';
import { friendlyBackendMessage } from '../lib/plainLanguage';
import type { AuditEvent, OperatorNotification } from '../types/occ';

interface ActivityViewProps {
  notifications: OperatorNotification[];
  auditEvents: AuditEvent[];
  onMarkNotificationRead: (id: string) => void;
}

export const ActivityView: React.FC<ActivityViewProps> = ({
  notifications,
  auditEvents,
  onMarkNotificationRead,
}) => {
  const unread = notifications.filter((n) => !n.read).length;

  return (
    <div className="space-y-6">
      {/* Notifications */}
      <NeoCard className="space-y-4">
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <Bell className="w-4 h-4 text-sky-300" />
            <div>
              <h2 className="font-display-syncopate text-sm text-white">
                Notifications &amp; Updates
              </h2>
              <p className="text-xs text-[#9E9CB5] mt-0.5">
                {unread} unread {unread === 1 ? 'update' : 'updates'} for your company workspace
              </p>
            </div>
          </div>
        </div>

        {notifications.length === 0 ? (
          <NeoInset className="text-xs text-[#9E9CB5]">
            No notifications right now.
          </NeoInset>
        ) : (
          <div className="space-y-2.5">
            {notifications.map((n) => (
              <NeoInset
                key={n.id}
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="space-y-1">
                  <div className="text-xs font-medium text-white">
                    {friendlyBackendMessage(n.title)}
                  </div>
                  <p className="text-xs text-[#B4B2C8]">{friendlyBackendMessage(n.summary)}</p>
                  <div className="text-[11px] text-[#9E9CB5] font-mono-tabular">
                    {new Date(n.created_at).toLocaleString()}
                  </div>
                </div>
                {!n.read ? (
                  <LiquidGlassButton
                    mode="blue"
                    size="xs"
                    onClick={() => onMarkNotificationRead(n.id)}
                  >
                    <Check className="w-3.5 h-3.5" />
                    <span>Mark as read</span>
                  </LiquidGlassButton>
                ) : (
                  <span className="text-[11px] text-[#9E9CB5]">Read</span>
                )}
              </NeoInset>
            ))}
          </div>
        )}
      </NeoCard>

      {/* Recent Actions Log in Plain Language */}
      <NeoCard className="space-y-4">
        <div className="flex items-center gap-2.5">
          <Activity className="w-4 h-4 text-sky-300" />
          <div>
            <h3 className="font-display-syncopate text-xs sm:text-sm text-white">
              Recent Company Actions
            </h3>
            <p className="text-xs text-[#9E9CB5] mt-0.5">
              A verified record of changes across your profile, documents, missions, and payments
            </p>
          </div>
        </div>

        {auditEvents.length === 0 ? (
          <NeoInset className="text-xs text-[#9E9CB5]">No recent actions recorded yet.</NeoInset>
        ) : (
          <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
            {auditEvents.map((a) => (
              <NeoInset
                key={a.id}
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
              >
                <div>
                  <div className="text-white">
                    {friendlyBackendMessage(
                      a.event_type
                        .toLowerCase()
                        .replace(/_/g, ' ')
                        .replace(/^\w/, (c) => c.toUpperCase()),
                    )}
                  </div>
                  <div className="text-[11px] text-[#9E9CB5] font-mono-tabular">
                    {new Date(a.timestamp).toLocaleString()}
                  </div>
                </div>
                <AuthoritativeStateText status={a.resulting_state} />
              </NeoInset>
            ))}
          </div>
        )}
      </NeoCard>
    </div>
  );
};
