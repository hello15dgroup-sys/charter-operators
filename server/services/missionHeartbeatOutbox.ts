import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { dispatchGasEmail } from './mailer.ts';
import { sendWebPushNotification } from './webPush.ts';

type HeartbeatOutboxRow = {
  id: string;
  heartbeat_id: string;
  mission_id: string;
  operator_quote_id: string;
  operator_id: string;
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

async function dispatchHeartbeatWebPush(
  admin: SupabaseClient,
  row: HeartbeatOutboxRow,
  payload: Record<string, unknown>,
  tail: string,
  route: string,
  deadline: Date | null,
  isReassigned: boolean,
): Promise<void> {
  const config = {
    publicKey: String(process.env.OMAEP_VAPID_PUBLIC_KEY || '').trim(),
    privateKey: String(process.env.OMAEP_VAPID_PRIVATE_KEY || '').trim(),
    subject: String(process.env.OMAEP_VAPID_SUBJECT || 'mailto:ops@15dwings.com.ng').trim(),
  };
  // Email remains the guaranteed fallback until the VAPID pair is provisioned.
  if (!config.publicKey || !config.privateKey) return;

  const [{ data: subscriptions, error: subscriptionError }, { data: heartbeat, error: heartbeatError }] = await Promise.all([
    admin.from('operator_mission_push_subscriptions')
      .select('id,endpoint,p256dh_key,auth_key')
      .eq('operator_id', row.operator_id)
      .eq('is_active', true),
    admin.from('mission_heartbeats')
      .select('heartbeat_config_id')
      .eq('id', row.heartbeat_id)
      .maybeSingle(),
  ]);
  if (subscriptionError) throw new Error('PUSH_SUBSCRIPTION_LOOKUP_FAILED: ' + subscriptionError.message);
  if (heartbeatError) throw new Error('PUSH_HEARTBEAT_LOOKUP_FAILED: ' + heartbeatError.message);
  if (!subscriptions?.length || !heartbeat?.heartbeat_config_id) return;

  const minutesRemaining = deadline
    ? Math.max(0, Math.ceil((deadline.getTime() - Date.now()) / 60000))
    : null;
  const pushPayload = {
    title: isReassigned ? '15D Wings™ Mission Reassigned' : '15D Wings™ Aircraft Availability',
    body: isReassigned
      ? `Mission ${row.mission_id}: your previous primary slot has been released.`
      : `Mission ${row.mission_id}: confirm aircraft ${tail || 'assigned to your ORM position'} for ${route}.`,
    mission_id: row.mission_id,
    heartbeat_id: row.heartbeat_id,
    tail_number: tail,
    route,
    ...(minutesRemaining === null ? {} : { minutes_remaining: minutesRemaining }),
    url: buildPortalLink(row.mission_id, row.heartbeat_id) || '/',
  };

  for (const subscription of subscriptions) {
    try {
      const result = await sendWebPushNotification(subscription, pushPayload, config);
      if (result.expired) {
        await admin.from('operator_mission_push_subscriptions')
          .update({ is_active: false, updated_at: new Date().toISOString() })
          .eq('id', subscription.id);
      }
      if (!result.ok) {
        console.warn('[15D OMAEP] Web Push endpoint rejected notification.', {
          subscriptionId: subscription.id, status: result.status, missionId: row.mission_id,
        });
        continue;
      }
      const { error: auditError } = await admin.from('mission_backup_heartbeat_events').insert({
        config_id: heartbeat.heartbeat_config_id,
        heartbeat_id: row.heartbeat_id,
        mission_id: row.mission_id,
        operator_quote_id: row.operator_quote_id,
        operator_id: row.operator_id,
        event_type: 'PUSH_SENT',
        idempotency_key: `OMAEP_PUSH_SENT:${row.heartbeat_id}:${subscription.id}`,
        actor: 'OMAEP_PUSH_DISPATCH',
        payload: { channel: 'WEB_PUSH', subscription_id: subscription.id, provider_status: result.status },
      });
      if (auditError && !/duplicate|unique/i.test(auditError.message)) {
        console.error('[15D OMAEP] PUSH_SENT audit insert failed.', { missionId: row.mission_id, message: auditError.message });
      }
    } catch (error) {
      console.error('[15D OMAEP] Web Push delivery failed; GAS email fallback continues.', {
        missionId: row.mission_id,
        subscriptionId: subscription.id,
        reason: error instanceof Error ? error.message : 'WEB_PUSH_DELIVERY_FAILED',
      });
    }
  }
}

function buildPortalLink(missionId: string, heartbeatId: string): string | null {
  const base = String(process.env.MTLEG_PUBLIC_URL || process.env.APP_URL || '').trim();
  if (!base) return null;
  try {
    const url = new URL('/', base);
    url.searchParams.set('mission_id', missionId);
    url.searchParams.set('heartbeat_id', heartbeatId);
    url.searchParams.set('alert', 'aircraft-availability');
    return url.toString();
  } catch {
    return null;
  }
}

export async function dispatchMissionHeartbeatOutbox(
  admin: SupabaseClient,
  limit = 40,
): Promise<{ claimed: number; sent: number; retrying: number }> {
  const workerId = 'OCC_MISSION_HEARTBEAT_MAIL_' + crypto.randomUUID();
  const { data: rows, error } = await admin.rpc('mission_claim_backup_heartbeat_outbox', {
    p_worker_id: workerId,
    p_limit: Math.max(1, Math.min(100, limit)),
  });
  if (error) throw new Error('Mission Heartbeat outbox claim failed: ' + error.message);

  let sent = 0;
  let retrying = 0;
  const claimed = (rows || []) as HeartbeatOutboxRow[];

  for (const row of claimed) {
    let dispatched = false;
    let reason: string | null = null;
    try {
      if (!['MISSION_AVAILABILITY_HEARTBEAT_REQUESTED', 'MISSION_AVAILABILITY_HEARTBEAT_ESCALATED', 'MISSION_AVAILABILITY_HEARTBEAT_REASSIGNED'].includes(row.event_type)) {
        throw new Error('UNSUPPORTED_HEARTBEAT_OUTBOX_EVENT');
      }

      const [operatorResult, quoteResult, missionResult] = await Promise.all([
        admin.from('operators').select('contact_email,company_name').eq('operator_id', row.operator_id).maybeSingle(),
        admin.from('operator_quotes').select('aircraft_tail_number,selection_rank,is_selected').eq('id', row.operator_quote_id).maybeSingle(),
        admin.from('missions').select('departure_airport,destination_airport,etd').eq('id', row.mission_id).maybeSingle(),
      ]);
      if (operatorResult.error) throw new Error('OPERATOR_LOOKUP_FAILED: ' + operatorResult.error.message);
      if (quoteResult.error) throw new Error('QUOTE_LOOKUP_FAILED: ' + quoteResult.error.message);
      if (missionResult.error) throw new Error('MISSION_LOOKUP_FAILED: ' + missionResult.error.message);

      const recipient = String(operatorResult.data?.contact_email || '').trim();
      if (!quoteResult.data) throw new Error('OPERATOR_QUOTE_NOT_FOUND');

      const payload = row.payload || {};
      const tail = String(payload.tail_number || quoteResult.data.aircraft_tail_number || '').trim();
      const isReassigned = row.event_type === 'MISSION_AVAILABILITY_HEARTBEAT_REASSIGNED';
      const isPrimary = payload.is_primary === true || quoteResult.data.is_selected === true;
      const role = isReassigned ? 'FORMER PRIMARY OPERATOR' : isPrimary ? 'PRIMARY OPERATOR' : `ORM POSITION ${quoteResult.data.selection_rank ?? 'BACKUP'}`;
      const route = [missionResult.data?.departure_airport, missionResult.data?.destination_airport]
        .filter(Boolean).join(' → ') || 'Route details available in the portal';
      const deadlineRaw = String(payload.response_deadline || '');
      const deadline = deadlineRaw && Number.isFinite(Date.parse(deadlineRaw))
        ? new Date(deadlineRaw)
        : null;
      const deadlineUtc = isReassigned ? 'Mission slot released' : deadline ? deadline.toISOString() : 'See live portal deadline';
      const deadlineWat = isReassigned ? 'Mission slot released' : deadline
        ? deadline.toLocaleString('en-GB', { timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'short' }) + ' WAT'
        : 'See live portal deadline';
      const portalLink = buildPortalLink(row.mission_id, row.heartbeat_id);

      await dispatchHeartbeatWebPush(admin, row, payload, tail, route, deadline, isReassigned);
      if (!recipient) throw new Error('OPERATOR_CONTACT_EMAIL_MISSING');

      const escalationLevel = Number(payload.escalation_level || 0);
      const isEscalated = row.event_type === 'MISSION_AVAILABILITY_HEARTBEAT_ESCALATED' || escalationLevel > 0;
      const subject = isReassigned
        ? `[MISSION REASSIGNED] Mission #${row.mission_id} — your previous slot has been released`
        : isEscalated
          ? `[MISSED MISSION WARNING] Mission #${row.mission_id} — immediate aircraft availability response required`
          : `[ACTION REQUIRED] Mission #${row.mission_id} — aircraft availability confirmation`;
      const text = [
        isReassigned ? '15D WINGS™ — MISSION REASSIGNED' : isEscalated ? '15D WINGS™ — MISSED MISSION WARNING' : '15D WINGS™ ORM AIRCRAFT AVAILABILITY CHECK',
        `Mission: ${row.mission_id}`,
        `Your position: ${role}`,
        `Aircraft tail: ${tail || 'Not supplied'}`,
        `Route: ${route}`,
        `Response deadline: ${deadlineUtc} (${deadlineWat})`,
        ...(isEscalated ? ['WARNING: The first availability response window was missed. This is the final response window before the ORM marks the asset unavailable and evaluates automatic rotation.'] : []),
        ...(isReassigned ? [
          `Replacement operator: ${String(payload.replacement_operator_id || 'Selected by ORM')}`,
          `Replacement tail: ${String(payload.replacement_tail_number || 'See mission workspace')}`,
          'The ORM has released your previous primary slot. Do not continue to represent the aircraft as assigned to this mission.',
        ] : []),
        '',
        ...(isReassigned
          ? ['This notice confirms that the ORM has reassigned the mission slot. Open the portal to review the current mission state.']
          : [
              'Confirm the aircraft state in the authenticated operator portal:',
              'AVAILABLE — aircraft remains available for this mission.',
              'SOFT_HELD — aircraft remains on soft hold for this mission.',
              'COMMITTED_ELSEWHERE — aircraft has been committed to another party.',
              'UNAVAILABLE — aircraft can no longer support this mission.',
            ]),
        '',
        ...(portalLink ? [`Open mission heartbeat: ${portalLink}`] : ['Open your authenticated operator portal to respond.']),
        '',
        ...(isReassigned
          ? ['The previous slot is released. Do not represent the former aircraft as assigned to this mission.']
          : [
              'A non-response by the deadline is recorded as an availability miss. A primary-asset miss may trigger automatic ORM rotation to the next eligible, freshly confirmed candidate.',
              'This message is an availability check, not a final dispatch instruction.',
            ]),
      ].join('\n');

      const safeLink = portalLink
        ? `<p><a href="${escapeHtml(portalLink)}" style="display:inline-block;background:#1877F2;color:#fff;text-decoration:none;padding:12px 18px;border-radius:8px;font-weight:700">OPEN MISSION &amp; RESPOND</a></p>`
        : '<p>Open your authenticated operator portal to respond.</p>';
      const html = `
        <div style="background:#09090D;color:#F8FAFC;font-family:Arial,sans-serif;padding:28px 18px">
          <div style="max-width:600px;margin:0 auto;background:#14151E;border:1px solid rgba(255,255,255,.12);border-radius:14px;padding:26px">
            <div style="font-size:11px;letter-spacing:2px;color:#38BDF8">15D WINGS™ · ORM AVAILABILITY CONTROL</div>
            <h2 style="color:#fff;margin:12px 0">${isReassigned ? 'MISSION REASSIGNED — previous slot released' : isEscalated ? 'MISSED MISSION WARNING — final response window' : 'Aircraft availability confirmation required'}</h2>
            <p>Hello ${escapeHtml(operatorResult.data?.company_name || 'Operator Team')},</p>
            <p>${isReassigned ? 'The ORM has released your previous primary slot and selected another positioned candidate. Do not continue to represent the previous aircraft as assigned to this mission.' : isEscalated ? 'The first availability response window was missed. Respond immediately before the ORM marks this aircraft unavailable and evaluates automatic rotation.' : 'A live availability confirmation is required for your position in this mission\'s Operator Rotational Matrix.'}</p>
            <div style="background:#09090D;border:1px solid rgba(255,255,255,.1);border-radius:10px;padding:14px;margin:16px 0">
              <p><strong>Mission:</strong> ${escapeHtml(row.mission_id)}</p>
              <p><strong>ORM position:</strong> ${escapeHtml(role)}</p>
              <p><strong>Aircraft tail:</strong> ${escapeHtml(tail || 'Not supplied')}</p>
              <p><strong>Route:</strong> ${escapeHtml(route)}</p>
              <p><strong>Response deadline:</strong> ${escapeHtml(deadlineWat)}</p>
            </div>
            ${isReassigned ? `<p><strong>Replacement operator:</strong> ${escapeHtml(payload.replacement_operator_id || 'Selected by ORM')}</p><p><strong>Replacement tail:</strong> ${escapeHtml(payload.replacement_tail_number || 'See mission workspace')}</p>` : `<p>Choose the actual aircraft state in the authenticated portal:</p><ul><li><strong>AVAILABLE</strong> — aircraft remains available.</li><li><strong>SOFT_HELD</strong> — aircraft remains on soft hold for this mission.</li><li><strong>COMMITTED_ELSEWHERE</strong> — aircraft has been committed to another party.</li><li><strong>UNAVAILABLE</strong> — aircraft can no longer support this mission.</li></ul>`}
            ${safeLink}
            <p style="font-size:12px;color:#94A3B8">${isReassigned ? 'The previous slot is released. Do not represent the former aircraft as assigned to this mission.' : 'A non-response by the deadline is recorded as an availability miss. A primary-asset miss may trigger automatic ORM rotation to the next eligible, freshly confirmed candidate.'}</p>
            <p style="font-size:11px;color:#64748B;border-top:1px solid rgba(255,255,255,.08);padding-top:14px">Automated mission control notification from 15D Wings™. This is an availability check, not a final dispatch instruction.</p>
          </div>
        </div>`;

      let secondaryCc: string | undefined;
      if (isEscalated && isPrimary && !isReassigned) {
        const { data: secondaryQuote } = await admin.from('operator_quotes')
          .select('operator_id')
          .eq('mission_id', row.mission_id)
          .eq('is_selected', false)
          .eq('status', 'POSITIONED')
          .order('selection_rank', { ascending: true })
          .limit(1)
          .maybeSingle();
        if (secondaryQuote?.operator_id) {
          const { data: secondaryOperator } = await admin.from('operators')
            .select('contact_email')
            .eq('operator_id', secondaryQuote.operator_id)
            .maybeSingle();
          secondaryCc = String(secondaryOperator?.contact_email || '').trim() || undefined;
        }
      }

      const result = await dispatchGasEmail({
        to: recipient,
        ...(secondaryCc ? { cc: secondaryCc } : {}),
        subject,
        text,
        html,
        template: isReassigned ? 'ORM_MISSION_REASSIGNED' : isEscalated ? 'ORM_AIRCRAFT_AVAILABILITY_HEARTBEAT_ESCALATION' : 'ORM_AIRCRAFT_AVAILABILITY_HEARTBEAT',
        metadata: { request_id: 'mission_hb_' + row.id.replace(/-/g, '') },
      });
      dispatched = result.dispatched;
      reason = result.reason || null;
    } catch (error) {
      reason = error instanceof Error ? error.message : 'MISSION_HEARTBEAT_MAIL_FAILED';
    }

    const completion = await admin.rpc('mission_complete_backup_heartbeat_outbox', {
      p_outbox_id: row.id,
      p_worker_id: workerId,
      p_success: dispatched,
      p_error: reason,
    });
    if (completion.error) {
      console.error('[15D ORM] Heartbeat outbox completion failed.', {
        outboxId: row.id,
        message: completion.error.message,
      });
      retrying += 1;
      continue;
    }
    if (dispatched) sent += 1;
    else retrying += 1;
  }

  return { claimed: claimed.length, sent, retrying };
}
