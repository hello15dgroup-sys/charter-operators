import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { dispatchGasEmail } from './mailer.ts';
import { buildMtlegEventEmail } from './mtlegMail.ts';

export interface MtlegNotificationInput {
  eventType: string;
  recipientType: 'OPERATOR' | 'ICC' | 'CLIENT' | 'BROKER' | 'STRATEGIC_AUTHORITY' | 'TREASURY';
  recipientUserId?: string | null;
  recipientEmail?: string | null;
  recipientOrganisationId?: string | null;
  title: string;
  message: string;
  actionPath?: string | null;
  resourceType: string;
  resourceId: string;
  dedupeKey: string;
  email?: {
    subject: string;
    heading: string;
    summary: string;
    reference: string;
    actionUrl?: string | null;
    actionLabel?: string;
  } | null;
}

export async function enqueueMtlegNotification(
  admin: SupabaseClient,
  input: MtlegNotificationInput,
): Promise<void> {
  if (!input.recipientUserId && !input.recipientEmail) return;

  await admin.from('mtleg_notifications').upsert({
    event_type: input.eventType,
    recipient_type: input.recipientType,
    recipient_user_id: input.recipientUserId || null,
    recipient_email: input.recipientEmail || null,
    recipient_organisation_id: input.recipientOrganisationId || null,
    title: input.title,
    message: input.message,
    action_path: input.actionPath || null,
    resource_type: input.resourceType,
    resource_id: input.resourceId,
    dedupe_key: input.dedupeKey,
  }, { onConflict: 'dedupe_key', ignoreDuplicates: true });

  if (!input.email || !input.recipientEmail) return;
  const built = buildMtlegEventEmail({
    subject: input.email.subject,
    heading: input.email.heading,
    summary: input.email.summary,
    reference: input.email.reference,
    actionUrl: input.email.actionUrl,
    actionLabel: input.email.actionLabel,
    eventType: input.eventType,
  });
  await admin.from('mtleg_notification_outbox').upsert({
    event_type: input.eventType,
    recipient_type: input.recipientType,
    recipient_email: input.recipientEmail,
    subject: built.subject,
    html_body: built.html,
    text_body: built.text,
    template_key: built.template,
    metadata: { resource_type: input.resourceType, resource_id: input.resourceId },
    dedupe_key: input.dedupeKey + ':EMAIL',
  }, { onConflict: 'dedupe_key', ignoreDuplicates: true });
}

export async function dispatchMtlegNotificationOutbox(
  admin: SupabaseClient,
  limit = 20,
): Promise<{ claimed: number; sent: number; retrying: number }> {
  const workerId = 'OCC_MTLEG_MAIL_' + crypto.randomUUID();
  const { data: rows, error } = await admin.rpc('mtleg_claim_notification_outbox', {
    p_worker_id: workerId,
    p_limit: Math.max(1, Math.min(100, limit)),
  });
  if (error) throw new Error('MTLEG outbox claim failed: ' + error.message);
  let sent = 0;
  let retrying = 0;

  for (const row of rows || []) {
    const result = await dispatchGasEmail({
      to: String(row.recipient_email),
      subject: String(row.subject),
      html: String(row.html_body),
      text: String(row.text_body),
      template: String(row.template_key || 'MTLEG_WORKFLOW_EVENT'),
      metadata: { request_id: 'mtleg_outbox_' + String(row.id).replace(/-/g, '') },
    });
    const completion = await admin.rpc('mtleg_complete_notification_outbox', {
      p_id: row.id,
      p_success: result.dispatched,
      p_error: result.reason || null,
    });
    if (completion.error) {
      console.error('[15D MTLEG] Outbox completion failed.', { id: row.id, message: completion.error.message });
      retrying += 1;
      continue;
    }
    if (result.dispatched) sent += 1;
    else retrying += 1;
  }
  return { claimed: (rows || []).length, sent, retrying };
}
