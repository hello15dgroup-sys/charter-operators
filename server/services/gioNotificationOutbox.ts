import type { SupabaseClient } from '@supabase/supabase-js';
import { dispatchGasEmail } from './mailer.ts';

type GioOutboxRow = {
  id: string;
  assignment_id: string;
  mission_id: string;
  gio_intel_id: string;
  event_type: string;
  payload: Record<string, unknown> | null;
};

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function portalLink(baseUrl: string, assignmentId: string, missionId: string): string | null {
  if (!baseUrl) return null;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'https:') return null;
    url.searchParams.set('assignment_id', assignmentId);
    url.searchParams.set('mission_id', missionId);
    return url.toString();
  } catch {
    return null;
  }
}

export async function dispatchGioNotificationOutbox(
  client: SupabaseClient,
  limit = 40,
): Promise<{ claimed: number; sent: number; failed: number }> {
  const workerId = `occ-gio-mailer-${crypto.randomUUID()}`;
  const { data, error } = await client.rpc('gio_claim_mission_notification_outbox', {
    p_worker_id: workerId,
    p_limit: limit,
  });
  if (error) throw new Error(`GIO_NOTIFICATION_OUTBOX_CLAIM_FAILED: ${error.message}`);

  const rows = (data || []) as GioOutboxRow[];
  let sent = 0;
  let failed = 0;
  const baseUrl = String(process.env.GIO_PORTAL_URL || '').trim();

  for (const row of rows) {
    try {
      const payload = row.payload || {};
      const [{ data: gio, error: gioError }, { data: mission, error: missionError }] = await Promise.all([
        client.from('gio_intel').select('id,name,email').eq('id', row.gio_intel_id).maybeSingle(),
        client.from('missions').select('id,departure_airport,destination_airport,etd,mission_reference').eq('id', row.mission_id).maybeSingle(),
      ]);
      if (gioError) throw new Error(gioError.message);
      if (missionError) throw new Error(missionError.message);
      if (!gio?.email || !mission) throw new Error('GIO_RECIPIENT_OR_MISSION_NOT_FOUND');

      const eventType = row.event_type;
      const isStandby = eventType === 'GIO_STANDBY_ASSIGNED';
      const isReassigned = eventType === 'GIO_TASK_REASSIGNED';
      const protocolType = String(payload.protocol_type || 'GROUND');
      const missionLabel = String(mission.mission_reference || row.mission_id);
      const route = `${mission.departure_airport || '—'} → ${mission.destination_airport || '—'}`;
      const etd = mission.etd ? new Date(mission.etd).toISOString() : 'Not published';
      const link = portalLink(baseUrl, row.assignment_id, row.mission_id);

      const subject = isStandby
        ? `[STANDBY ALERT] 15D Wings™ Mission #${missionLabel} — readiness confirmation required`
        : isReassigned
          ? `[GIO TASK REASSIGNED] 15D Wings™ Mission #${missionLabel} — acknowledge your primary assignment`
          : `[ACTION REQUIRED] 15D Wings™ GIO Task — Mission #${missionLabel}`;

      const actionText = isStandby
        ? 'You have been shortlisted as a standby Ground Intelligence Officer. Confirm whether you are READY or UNAVAILABLE in the Protocol portal. Do not begin primary execution unless the system promotes your assignment.'
        : isReassigned
          ? 'The ORM/Protocol assignment engine has promoted you to the primary GIO position. Open the Protocol portal and acknowledge the assignment.'
          : 'You are the primary Ground Intelligence Officer assigned to this mission. Open the Protocol portal and acknowledge the task.';

      const text = [
        `Hello ${gio.name || 'Ground Intelligence Officer'},`,
        '',
        '15D WINGS™ — GROUND INTELLIGENCE & WELCOME PROTOCOL',
        `Mission: ${missionLabel}`,
        `Task: ${protocolType}`,
        `Route: ${route}`,
        `Scheduled departure: ${etd}`,
        `Assignment status: ${String(payload.assignment_status || (isStandby ? 'SHORTLISTED' : 'ASSIGNED'))}`,
        '',
        actionText,
        ...(link ? [`Open Protocol assignment: ${link}`] : ['Open your authenticated Protocol portal and locate the mission shown above.']),
        '',
        'This is an automated operational alert. Acknowledgement and subsequent field milestones are recorded in the 15D Wings audit trail.',
      ].join('\n');

      const html = `
        <div style="background:#09090D;color:#F8FAFC;font-family:Arial,sans-serif;padding:28px 18px">
          <div style="max-width:620px;margin:0 auto;background:#14151E;border:1px solid rgba(255,255,255,.12);border-radius:14px;padding:26px">
            <div style="font-size:11px;letter-spacing:2px;color:#38BDF8">15D WINGS™ · PROTOCOL</div>
            <h2 style="margin:14px 0;color:#fff">${escapeHtml(subject)}</h2>
            <p style="color:#CBD5E1;line-height:1.6">Hello ${escapeHtml(gio.name || 'Ground Intelligence Officer')},</p>
            <p style="color:#CBD5E1;line-height:1.6">${escapeHtml(actionText)}</p>
            <div style="background:#09090D;border:1px solid rgba(255,255,255,.1);border-radius:10px;padding:14px;margin:18px 0">
              <p><strong>Mission:</strong> ${escapeHtml(missionLabel)}</p>
              <p><strong>Task:</strong> ${escapeHtml(protocolType)}</p>
              <p><strong>Route:</strong> ${escapeHtml(route)}</p>
              <p><strong>Scheduled departure:</strong> ${escapeHtml(etd)}</p>
            </div>
            ${link ? `<p style="margin:24px 0"><a href="${escapeHtml(link)}" style="display:inline-block;background:#1877F2;color:#fff;text-decoration:none;padding:12px 18px;border-radius:8px;font-weight:bold">Open Protocol Assignment</a></p>` : '<p>Open your authenticated Protocol portal and locate the mission shown above.</p>'}
            <p style="font-size:11px;color:#94A3B8;border-top:1px solid rgba(255,255,255,.08);padding-top:14px">Automated operational notification from 15D Wings™. Acknowledgement and field milestones are timestamped in the mission audit trail.</p>
          </div>
        </div>`;

      const delivery = await dispatchGasEmail({
        to: gio.email,
        subject,
        text,
        html,
        template: isStandby ? 'GIO_STANDBY_ASSIGNMENT' : isReassigned ? 'GIO_TASK_REASSIGNED' : 'GIO_TASK_ASSIGNED',
        metadata: { request_id: `gio_task_${row.id.replace(/-/g, '')}` },
      });
      if (!delivery.dispatched) throw new Error(delivery.reason || 'GIO_NOTIFICATION_DELIVERY_FAILED');

      const { error: completeError } = await client.rpc('gio_complete_mission_notification_outbox', {
        p_outbox_id: row.id,
        p_worker_id: workerId,
        p_success: true,
        p_error: null,
      });
      if (completeError) throw new Error(completeError.message);
      sent += 1;
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : 'GIO_NOTIFICATION_DELIVERY_FAILED';
      const { error: completeError } = await client.rpc('gio_complete_mission_notification_outbox', {
        p_outbox_id: row.id,
        p_worker_id: workerId,
        p_success: false,
        p_error: reason,
      });
      if (completeError) console.error('[15D GIO] Could not release failed notification outbox item.', completeError.message);
      failed += 1;
    }
  }

  return { claimed: rows.length, sent, failed };
}
