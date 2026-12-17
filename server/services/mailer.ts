import { store } from '../store.ts';

const AUTO_COPY_RECIPIENT = '15dgroup.ng@gmail.com';
const GAS_FETCH_TIMEOUT_MS = 20000;

export interface MailDispatchResult {
  dispatched: boolean;
  reason?: string;
}

export interface MailAttachment {
  filename: string;
  mime_type: string;
  content_base64: string;
}

const DEFAULT_GAS_MAIL_WEBHOOK_URL =
  'https://script.google.com/macros/s/AKfycbxY9oQOJRkcKYVzqLo7TKEZsrisXp6qn6Iu6tVHs6ozPmy2JJE6-QsPeic4TQWmvG8Lzg/exec';
const RETIRED_GAS_MAIL_WEBHOOK_URL =
  'https://script.google.com/macros/s/AKfycby41evvn9L3Byx9YBdj09SYsZZmKSbvKJmsiI6F4WclQB2ylJPC9RhcpcmK0VuZX2HI/exec';

function getGasWebhookUrl(): string {
  const configured = String(
    process.env.GAS_MAIL_WEBHOOK_URL ||
      process.env.GAS_WEBHOOK_URL ||
      process.env.MAIL_GAS_URL ||
      process.env.GAS_MAIL_URL ||
      process.env.GAS_LINK ||
      process.env.GAS_URL ||
      '',
  ).trim();
  if (!configured || configured === RETIRED_GAS_MAIL_WEBHOOK_URL) {
    return DEFAULT_GAS_MAIL_WEBHOOK_URL;
  }
  return configured;
}

function getAppBaseUrl(): string {
  return String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.local') || lower === 'metadata.google.internal') {
    return true;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(lower)) {
    if (lower === '127.0.0.1' || lower === '::1') return true;
    if (lower.startsWith('10.') || lower.startsWith('192.168.') || lower.startsWith('169.254.')) {
      return true;
    }
    const octets = lower.split('.').map(Number);
    if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) {
      return true;
    }
  }
  return false;
}

function validateSafeGasUrl(rawUrl: string): URL | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return null;
    if (isPrivateOrLoopbackHost(parsed.hostname)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function escapeHtml(value: string): string {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeEmailList(input?: string | string[] | null): string[] {
  if (!input) return [];
  const rawList = Array.isArray(input) ? input : [input];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of rawList) {
    for (const part of String(item || '').split(',')) {
      const cleaned = part.trim();
      const lower = cleaned.toLowerCase();
      if (!cleaned || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned)) continue;
      if (seen.has(lower)) continue;
      seen.add(lower);
      result.push(cleaned);
    }
  }
  return result;
}

export function getMailerReadiness(): {
  configured: boolean;
  urlConfigured: boolean;
  secretConfigured: boolean;
} {
  const urlConfigured = validateSafeGasUrl(getGasWebhookUrl()) !== null;
  return {
    configured: urlConfigured,
    urlConfigured,
    secretConfigured: true,
  };
}

export function isMailerConfigured(): boolean {
  return getMailerReadiness().configured;
}

export function buildGasMailPayload(params: {
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  subject: string;
  text: string;
  html: string;
  template: string;
  metadata?: Record<string, string>;
  attachments?: MailAttachment[];
}): {
  request_id: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  html_body: string;
  text_body: string;
  from_address: string;
  template: string;
  attachments?: MailAttachment[];
} {
  const toList = normalizeEmailList(params.to);
  if (toList.length === 0) {
    throw new Error('At least one valid primary recipient is required');
  }
  const toSet = new Set(toList.map((e) => e.toLowerCase()));

  const ccList = normalizeEmailList([
    ...(Array.isArray(params.cc) ? params.cc : params.cc ? [params.cc] : []),
  ]).filter((email) => !toSet.has(email.toLowerCase()));
  const ccSet = new Set(ccList.map((e) => e.toLowerCase()));

  const bccList = normalizeEmailList([
    ...(Array.isArray(params.bcc) ? params.bcc : params.bcc ? [params.bcc] : []),
    AUTO_COPY_RECIPIENT,
  ]).filter((email) => !toSet.has(email.toLowerCase()) && !ccSet.has(email.toLowerCase()));

  const attachments = (params.attachments || []).slice(0, 2).map((attachment) => {
    const filename = String(attachment.filename || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
    const mime_type = String(attachment.mime_type || '').toLowerCase();
    const content_base64 = String(attachment.content_base64 || '');
    if (!filename || !['text/html', 'application/pdf', 'image/png', 'image/jpeg'].includes(mime_type)
      || !/^[A-Za-z0-9+/]*={0,2}$/.test(content_base64) || content_base64.length > 5_600_000) {
      throw new Error('Invalid or oversized email attachment');
    }
    return { filename, mime_type, content_base64 };
  });
  const rawUuid = (params.metadata?.request_id || crypto.randomUUID()).replace(/[^a-zA-Z0-9_-]/g, '');
  const requestId = (
    rawUuid.length >= 12 && rawUuid.length <= 120
      ? rawUuid
      : `req_${crypto.randomUUID().replace(/-/g, '')}`
  ).slice(0, 120);

  return {
    request_id: requestId,
    to: [toList[0]],
    cc: [...toList.slice(1), ...ccList],
    bcc: bccList,
    subject: params.subject.slice(0, 240),
    html_body: params.html,
    text_body: params.text || 'This message is best viewed in an HTML-capable email client.',
    from_address: 'ops@15dwings.com.ng',
    template: params.template,
    ...(attachments.length ? { attachments } : {}),
  };
}

export async function dispatchGasEmail(params: {
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  subject: string;
  text: string;
  html: string;
  template: string;
  metadata?: Record<string, string>;
  attachments?: MailAttachment[];
}): Promise<MailDispatchResult> {
  const safeUrl = validateSafeGasUrl(getGasWebhookUrl());
  if (!safeUrl) {
    console.error('[15D OCC] GAS mail dispatch skipped: GAS_MAIL_WEBHOOK_URL missing or invalid.');
    return { dispatched: false, reason: 'GAS_MAIL_WEBHOOK_URL not configured' };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), GAS_FETCH_TIMEOUT_MS);

  try {
    const payload = buildGasMailPayload(params);

    const res = await fetch(safeUrl.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      redirect: 'follow',
      signal: controller.signal,
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const reason = `GAS relay returned HTTP ${res.status}`;
      console.error('[15D OCC] GAS mail dispatch HTTP error.', { template: params.template, status: res.status });
      return { dispatched: false, reason };
    }

    const responseText = await res.text().catch(() => '');
    let parsed: { result?: string; ok?: boolean; accepted?: boolean; code?: string; error?: string; message?: string; attachments_attached?: boolean };
    try {
      parsed = JSON.parse(responseText) as {
        result?: string;
        ok?: boolean;
        accepted?: boolean;
        code?: string;
        error?: string;
        message?: string;
        attachments_attached?: boolean;
      };
    } catch {
      const reason = `GAS relay returned a non-JSON acknowledgement (HTTP ${res.status})`;
      console.error('[15D OCC] GAS mail dispatch non-JSON response.', { template: params.template, status: res.status });
      return { dispatched: false, reason };
    }

    if (parsed?.result === 'accepted' || parsed?.ok === true || parsed?.accepted === true) {
      if ((params.attachments || []).length > 0 && parsed.attachments_attached !== true) {
        return { dispatched: false, reason: 'The mail relay accepted the message but did not confirm that the signed agreement attachment was included. Download the signed copy from Compliance.' };
      }
      return { dispatched: true };
    }

    const code = parsed?.code || parsed?.error || parsed?.result || 'UNKNOWN_REJECTION';
    const message = parsed?.message ? `: ${parsed.message}` : '';
    let reason = `${code}${message}`;
    if (code === 'SENDER_ALIAS_NOT_CONFIGURED') {
      reason = 'Sender alias ops@15dwings.com.ng is not configured on the executing Gmail account.';
    }

    console.error('[15D OCC] GAS mail dispatch rejected.', { template: params.template, reason: reason.slice(0, 200) });
    return { dispatched: false, reason };
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'Mail dispatch failed';
    console.error('[15D OCC] GAS mail dispatch exception.', { template: params.template, reason: reason.slice(0, 200) });
    return {
      dispatched: false,
      reason,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

function wrapEmailLayout(title: string, bodyHtml: string): string {
  return `
  <div style="background:#09090D;color:#F8FAFC;font-family:Arial,sans-serif;padding:32px 20px;">
    <div style="max-width:560px;margin:0 auto;background:#14151E;border:1px solid rgba(255,255,255,0.12);border-radius:16px;padding:28px;">
      <div style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#38BDF8;margin-bottom:8px;">15D WINGS™ · OPERATORS COMMAND CENTER</div>
      <h2 style="margin:0 0 16px 0;font-size:20px;color:#FFFFFF;">${escapeHtml(title)}</h2>
      <div style="font-size:14px;line-height:1.6;color:#CBD5E1;">${bodyHtml}</div>
      <div style="margin-top:24px;padding-top:16px;border-top:1px solid rgba(255,255,255,0.08);font-size:12px;color:#94A3B8;">
        This is an automated security and operations message from 15D Wings™.
      </div>
    </div>
  </div>`;
}

export function resolveOperatorEmails(
  organisationId: string,
  preferredEmails?: string[],
): string[] {
  const org = store.organisations.find((o) => o.id === organisationId);
  const ownerOrAdminUserIds = store.memberships
    .filter(
      (m) =>
        m.organisation_id === organisationId &&
        m.status === 'ACTIVE' &&
        (m.role === 'ORG_OWNER' || m.role === 'ADMIN'),
    )
    .map((m) => m.user_id);

  const memberEmails = ownerOrAdminUserIds
    .map((userId) => store.users.find((u) => u.id === userId)?.email || '')
    .filter(Boolean);

  return normalizeEmailList([
    ...(preferredEmails || []),
    org?.business_email || '',
    ...memberEmails,
  ]);
}

export async function sendOperatorCommunicationEmail(params: {
  to: string | string[];
  cc?: string | string[];
  title: string;
  subject: string;
  greetingName?: string;
  summaryLines: string[];
  details?: Array<{ label: string; value: string }>;
  ctaLabel?: string;
  ctaPath?: string;
  template: string;
  metadata?: Record<string, string>;
}): Promise<MailDispatchResult> {
  const baseUrl = getAppBaseUrl();
  const ctaLink =
    baseUrl && params.ctaPath
      ? `${baseUrl}${params.ctaPath.startsWith('/') ? '' : '/'}${params.ctaPath}`
      : '';

  const detailsList = (params.details || []).filter((d) => d.value);
  const detailsHtml =
    detailsList.length > 0
      ? `<div style="background:#09090D;border:1px solid rgba(255,255,255,0.1);border-radius:10px;padding:14px 16px;margin:16px 0;">
          ${detailsList
            .map(
              (item) =>
                `<div style="margin:6px 0;font-size:13px;"><span style="color:#94A3B8;">${escapeHtml(item.label)}:</span> <strong style="color:#F8FAFC;">${escapeHtml(item.value)}</strong></div>`,
            )
            .join('')}
         </div>`
      : '';

  const greeting = params.greetingName || 'Operator Team';
  const bodyHtml = `<p>Hello ${escapeHtml(greeting)},</p>
    ${params.summaryLines.map((line) => `<p>${escapeHtml(line)}</p>`).join('')}
    ${detailsHtml}
    ${
      ctaLink && params.ctaLabel
        ? `<p><a href="${escapeHtml(ctaLink)}" style="display:inline-block;background:#0284C7;color:#FFFFFF;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:bold;">${escapeHtml(params.ctaLabel)}</a></p>`
        : ''
    }`;

  const textParts = [
    `Hello ${greeting},`,
    ...params.summaryLines,
    ...detailsList.map((item) => `${item.label}: ${item.value}`),
    ...(ctaLink ? [`Open portal: ${ctaLink}`] : []),
  ];

  return dispatchGasEmail({
    to: params.to,
    cc: params.cc,
    subject: params.subject,
    text: textParts.join('\n\n'),
    html: wrapEmailLayout(params.title, bodyHtml),
    template: params.template,
    metadata: params.metadata,
  });
}

export async function notifyOperatorByOrganisation(params: {
  organisationId: string;
  preferredEmails?: string[];
  title: string;
  subject: string;
  summaryLines: string[];
  details?: Array<{ label: string; value: string }>;
  ctaLabel?: string;
  ctaPath?: string;
  template: string;
  metadata?: Record<string, string>;
}): Promise<MailDispatchResult> {
  try {
    const org = store.organisations.find((o) => o.id === params.organisationId);
    const recipients = resolveOperatorEmails(params.organisationId, params.preferredEmails);
    if (recipients.length === 0) {
      return { dispatched: false, reason: 'No valid operator recipient email resolved' };
    }
    return await sendOperatorCommunicationEmail({
      to: recipients,
      title: params.title,
      subject: params.subject,
      greetingName: org?.legal_name || 'Operator Team',
      summaryLines: params.summaryLines,
      details: params.details,
      ctaLabel: params.ctaLabel,
      ctaPath: params.ctaPath,
      template: params.template,
      metadata: {
        ...(params.metadata || {}),
        organisation_id: params.organisationId,
        organisation_name: org?.legal_name || '',
      },
    });
  } catch (err) {
    return {
      dispatched: false,
      reason: err instanceof Error ? err.message : 'Operator notification dispatch failed',
    };
  }
}

export async function sendVerificationEmail(params: {
  to: string;
  fullName: string;
  organisationName: string;
  verificationToken: string;
}): Promise<MailDispatchResult> {
  const baseUrl = getAppBaseUrl();
  const verifyLink = baseUrl
    ? `${baseUrl}/?verify_email=${encodeURIComponent(params.to)}&token=${encodeURIComponent(params.verificationToken)}`
    : '';

  const html = wrapEmailLayout(
    'Verify your operator email address',
    `<p>Hello ${escapeHtml(params.fullName)},</p>
     <p>Your operator account for <strong>${escapeHtml(params.organisationName)}</strong> has been created.</p>
     <p>Use this verification code to activate your workspace (expires in 1 hour):</p>
     <div style="background:#09090D;border:1px solid rgba(56,189,248,0.4);border-radius:10px;padding:16px 20px;font-family:monospace;font-size:26px;font-weight:bold;color:#FFFFFF;letter-spacing:4px;text-align:center;margin:14px 0;">${escapeHtml(params.verificationToken)}</div>
     <p style="font-size:12px;color:#94A3B8;">This verification code expires in 1 hour.</p>
     ${
       verifyLink
         ? `<p><a href="${escapeHtml(verifyLink)}" style="display:inline-block;background:#0284C7;color:#FFFFFF;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:bold;">Verify Email Address</a></p>`
         : ''
     }`,
  );

  return dispatchGasEmail({
    to: params.to,
    subject: `15D Wings™ OCC — Verification Code: ${params.verificationToken}`,
    text: `Hello ${params.fullName}, your verification code for ${params.organisationName} is: ${params.verificationToken} (expires in 1 hour).${verifyLink ? `\nVerify link: ${verifyLink}` : ''}`,
    html,
    template: 'EMAIL_VERIFICATION',
  });
}

export async function sendAccessCodeInvitationEmail(params: {
  to: string;
  operatorName: string;
  accessCode: string;
  expiresAt: string;
  category: string;
}): Promise<MailDispatchResult> {
  const baseUrl = getAppBaseUrl();
  const inviteLink = baseUrl
    ? `${baseUrl}/?access_code=${encodeURIComponent(params.accessCode)}`
    : '';

  const html = wrapEmailLayout(
    'Your 15D Wings™ Operator Invitation',
    `<p>Hello ${escapeHtml(params.operatorName)},</p>
     <p>You have been invited to join the <strong>15D Wings™ Operators Command Center</strong> (${escapeHtml(params.category)}).</p>
     <p>Use this access code to register your airline workspace:</p>
     <div style="background:#09090D;border:1px solid rgba(52,211,153,0.4);border-radius:10px;padding:14px 18px;font-family:monospace;font-size:18px;color:#FFFFFF;letter-spacing:1px;margin:14px 0;">${escapeHtml(params.accessCode)}</div>
     <p style="font-size:12px;color:#94A3B8;">Valid until ${escapeHtml(params.expiresAt.slice(0, 10))}</p>
     ${
       inviteLink
         ? `<p><a href="${escapeHtml(inviteLink)}" style="display:inline-block;background:#059669;color:#FFFFFF;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:bold;">Accept Invitation</a></p>`
         : ''
     }`,
  );

  return dispatchGasEmail({
    to: params.to,
    subject: `15D Wings™ Invitation Code: ${params.accessCode}`,
    text: `Hello ${params.operatorName}, your 15D Wings™ OCC invitation code is ${params.accessCode} (valid until ${params.expiresAt.slice(0, 10)}).${inviteLink ? `\nRegister here: ${inviteLink}` : ''}`,
    html,
    template: 'ACCESS_CODE_INVITATION',
  });
}

export async function sendTeamInvitationEmail(params: {
  to: string;
  fullName: string;
  organisationName: string;
  role: string;
  invitedBy: string;
  resetToken: string;
}): Promise<MailDispatchResult> {
  const baseUrl = getAppBaseUrl();
  const setupLink = baseUrl
    ? `${baseUrl}/?reset_token=${encodeURIComponent(params.resetToken)}`
    : '';

  const html = wrapEmailLayout(
    `You were invited to ${params.organisationName}`,
    `<p>Hello ${escapeHtml(params.fullName)},</p>
     <p><strong>${escapeHtml(params.invitedBy)}</strong> invited you to join <strong>${escapeHtml(params.organisationName)}</strong> on 15D Wings™ OCC as <strong>${escapeHtml(params.role)}</strong>.</p>
     <p>Set your account password using this one-time setup code:</p>
     <div style="background:#09090D;border:1px solid rgba(56,189,248,0.4);border-radius:10px;padding:14px 18px;font-family:monospace;font-size:18px;color:#FFFFFF;letter-spacing:1px;margin:14px 0;">${escapeHtml(params.resetToken)}</div>
     ${
       setupLink
         ? `<p><a href="${escapeHtml(setupLink)}" style="display:inline-block;background:#0284C7;color:#FFFFFF;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:bold;">Set Your Password &amp; Sign In</a></p>`
         : ''
     }`,
  );

  return dispatchGasEmail({
    to: params.to,
    subject: `15D Wings™ OCC — Team Invitation for ${params.organisationName}`,
    text: `Hello ${params.fullName}, ${params.invitedBy} invited you to ${params.organisationName} (${params.role}). Set your password with code: ${params.resetToken}${setupLink ? `\nLink: ${setupLink}` : ''}`,
    html,
    template: 'TEAM_INVITATION',
  });
}

export async function sendPasswordResetEmail(params: {
  to: string;
  fullName: string;
  resetToken: string;
}): Promise<MailDispatchResult> {
  const baseUrl = getAppBaseUrl();
  const resetLink = baseUrl
    ? `${baseUrl}/?reset_token=${encodeURIComponent(params.resetToken)}`
    : '';

  const html = wrapEmailLayout(
    'Reset your 15D Wings™ OCC password',
    `<p>Hello ${escapeHtml(params.fullName)},</p>
     <p>We received a request to reset your password. Enter this recovery code in the sign-in screen (expires in 1 hour):</p>
     <div style="background:#09090D;border:1px solid rgba(251,191,36,0.4);border-radius:10px;padding:16px 20px;font-family:monospace;font-size:24px;font-weight:bold;color:#FFFFFF;letter-spacing:3px;text-align:center;margin:14px 0;">${escapeHtml(params.resetToken)}</div>
     <p style="font-size:12px;color:#94A3B8;">This recovery code expires in 1 hour.</p>
     ${
       resetLink
         ? `<p><a href="${escapeHtml(resetLink)}" style="display:inline-block;background:#D97706;color:#FFFFFF;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:bold;">Reset Password</a></p>`
         : ''
     }
     <p style="font-size:12px;color:#94A3B8;">If you did not request this, you can safely ignore this email.</p>`,
  );

  return dispatchGasEmail({
    to: params.to,
    subject: `15D Wings™ OCC — Password Reset Code: ${params.resetToken}`,
    text: `Hello ${params.fullName}, your password reset code is: ${params.resetToken} (expires in 1 hour).${resetLink ? `\nReset link: ${resetLink}` : ''}`,
    html,
    template: 'PASSWORD_RESET',
  });
}
