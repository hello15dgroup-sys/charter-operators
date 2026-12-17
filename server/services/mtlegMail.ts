import { dispatchGasEmail, type MailDispatchResult } from './mailer.ts';

function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function buildMtlegEventEmail(input: {
  subject: string;
  heading: string;
  summary: string;
  reference: string;
  actionUrl?: string | null;
  actionLabel?: string;
  eventType: string;
}): { subject: string; html: string; text: string; template: string } {
  let action = '';
  let plainAction = '';
  if (input.actionUrl) {
    const url = new URL(input.actionUrl);
    if (url.protocol !== 'https:') throw new Error('MTLEG action URL must be HTTPS.');
    action = '<p style="margin:24px 0 0"><a href="' + escapeHtml(url.toString()) +
      '" style="display:inline-block;background:#1877F2;color:#fff;text-decoration:none;padding:13px 20px;font-weight:700;font-size:12px;">' +
      escapeHtml(input.actionLabel || 'OPEN MTLEG WORKSPACE') + '</a></p>';
    plainAction = '\\n\\n' + (input.actionLabel || 'Open MTLEG workspace') + ': ' + url.toString();
  }
  const html = '<div style="margin:0;background:#080A0F;padding:28px 16px;color:#F6F7F9;font-family:Arial,Helvetica,sans-serif">' +
    '<div style="max-width:620px;margin:0 auto;border:1px solid #252A34;background:#11151D">' +
    '<div style="padding:22px 26px;border-bottom:1px solid #252A34"><div style="font-size:11px;letter-spacing:3px;color:#8CB8FF;font-weight:700">15D WINGS™</div>' +
    '<div style="font-size:10px;letter-spacing:2px;color:#A7AFBD;margin-top:7px">EMPTY LEG INTELLIGENCE</div></div>' +
    '<div style="padding:28px 26px"><div style="font-size:10px;letter-spacing:2px;color:#B9A06A;font-weight:700">' +
    escapeHtml(input.eventType) + '</div><h1 style="font-size:23px;line-height:1.3;color:#fff;margin:12px 0 16px">' +
    escapeHtml(input.heading) + '</h1><p style="font-size:14px;line-height:1.7;color:#D5D9E2">' +
    escapeHtml(input.summary) + '</p><div style="margin-top:18px;padding:14px 16px;background:#090C12;border:1px solid #293241">' +
    '<div style="font-size:10px;color:#A7AFBD;letter-spacing:1px">MTLEG REFERENCE</div><div style="font-size:14px;color:#fff;margin-top:5px">' +
    escapeHtml(input.reference) + '</div></div>' + action + '</div>' +
    '<div style="padding:16px 26px;border-top:1px solid #252A34;color:#7F8998;font-size:11px;line-height:1.6">15D Wings™ · Architects of Certainty<br/>Automated MTLEG workflow notification.</div>' +
    '</div></div>';
  const text = '15D WINGS™ — EMPTY LEG INTELLIGENCE\\n\\n' + input.heading + '\\n\\n' +
    input.summary + '\\n\\nMTLEG Reference: ' + input.reference + plainAction;
  return { subject: input.subject, html, text, template: 'MTLEG_WORKFLOW_EVENT' };
}

export async function sendMtlegEventEmail(input: {
  to: string | string[];
  subject: string;
  heading: string;
  summary: string;
  reference: string;
  actionUrl?: string | null;
  actionLabel?: string;
  eventType: string;
}): Promise<MailDispatchResult> {
  const recipients = Array.isArray(input.to) ? input.to : [input.to];
  const valid = recipients.map(value => String(value || '').trim())
    .filter(value => /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(value));
  if (!valid.length) return { dispatched: false, reason: 'No valid MTLEG notification recipients.' };
  try {
    const message = buildMtlegEventEmail(input);
    return await dispatchGasEmail({
      to: valid,
      ...message,
      metadata: { request_id: 'mtleg_' + input.eventType.toLowerCase() + '_' + crypto.randomUUID() },
    });
  } catch (error) {
    return { dispatched: false, reason: error instanceof Error ? error.message : 'MTLEG email build failed.' };
  }
}
