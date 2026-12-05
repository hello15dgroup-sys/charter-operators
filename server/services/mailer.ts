import net from 'node:net';

export interface MailDispatchResult {
  dispatched: boolean;
  reason?: string;
}

function getGasWebhookUrl(): string {
  return String(
    process.env.GAS_MAIL_WEBHOOK_URL ||
      process.env.GAS_WEBHOOK_URL ||
      process.env.MAIL_GAS_URL ||
      process.env.GAS_MAIL_URL ||
      process.env.GAS_LINK ||
      process.env.GAS_URL ||
      '',
  ).trim();
}

function getGasSecret(): string {
  return String(process.env.GAS_MAIL_SECRET || '').trim();
}

function getAppBaseUrl(): string {
  return String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.local') || lower === 'metadata.google.internal') {
    return true;
  }
  if (net.isIP(lower)) {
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

export function isMailerConfigured(): boolean {
  return validateSafeGasUrl(getGasWebhookUrl()) !== null;
}

export async function dispatchGasEmail(params: {
  to: string;
  subject: string;
  text: string;
  html: string;
  template: string;
  metadata?: Record<string, string>;
}): Promise<MailDispatchResult> {
  const safeUrl = validateSafeGasUrl(getGasWebhookUrl());
  if (!safeUrl) {
    return { dispatched: false, reason: 'GAS_MAIL_WEBHOOK_URL not configured' };
  }

  try {
    const secret = getGasSecret();
    const res = await fetch(safeUrl.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      redirect: 'follow',
      body: JSON.stringify({
        to: params.to,
        subject: params.subject,
        text: params.text,
        html: params.html,
        template: params.template,
        metadata: params.metadata || {},
        ...(secret ? { secret } : {}),
      }),
    });

    if (!res.ok) {
      return { dispatched: false, reason: `GAS relay returned HTTP ${res.status}` };
    }
    const text = await res.text().catch(() => '');
    try {
      const parsed = JSON.parse(text) as { ok?: boolean; error?: string };
      if (parsed && parsed.ok === false) {
        return { dispatched: false, reason: parsed.error || 'GAS relay rejected request' };
      }
    } catch {
      // GAS HTML/plain OK responses are acceptable on HTTP 200
    }
    return { dispatched: true };
  } catch (err) {
    return {
      dispatched: false,
      reason: err instanceof Error ? err.message : 'Mail dispatch failed',
    };
  }
}

function wrapEmailLayout(title: string, bodyHtml: string): string {
  return `
  <div style="background:#09090D;color:#F8FAFC;font-family:Arial,sans-serif;padding:32px 20px;">
    <div style="max-width:560px;margin:0 auto;background:#14151E;border:1px solid rgba(255,255,255,0.12);border-radius:16px;padding:28px;">
      <div style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#38BDF8;margin-bottom:8px;">15D WINGS · OPERATORS COMMAND CENTER</div>
      <h2 style="margin:0 0 16px 0;font-size:20px;color:#FFFFFF;">${escapeHtml(title)}</h2>
      <div style="font-size:14px;line-height:1.6;color:#CBD5E1;">${bodyHtml}</div>
      <div style="margin-top:24px;padding-top:16px;border-top:1px solid rgba(255,255,255,0.08);font-size:12px;color:#94A3B8;">
        This is an automated security and operations message from 15D Wings.
      </div>
    </div>
  </div>`;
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
     <p>Use this verification code to activate your workspace:</p>
     <div style="background:#09090D;border:1px solid rgba(56,189,248,0.4);border-radius:10px;padding:14px 18px;font-family:monospace;font-size:18px;color:#FFFFFF;letter-spacing:1px;margin:14px 0;">${escapeHtml(params.verificationToken)}</div>
     ${
       verifyLink
         ? `<p><a href="${escapeHtml(verifyLink)}" style="display:inline-block;background:#0284C7;color:#FFFFFF;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:bold;">Verify Email Address</a></p>`
         : ''
     }`,
  );

  return dispatchGasEmail({
    to: params.to,
    subject: '15D Wings OCC — Verify your email address',
    text: `Hello ${params.fullName}, your verification code for ${params.organisationName} is: ${params.verificationToken}${verifyLink ? `\nVerify link: ${verifyLink}` : ''}`,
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
    'Your 15D Wings Operator Invitation',
    `<p>Hello ${escapeHtml(params.operatorName)},</p>
     <p>You have been invited to join the <strong>15D Wings Operators Command Center</strong> (${escapeHtml(params.category)}).</p>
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
    subject: `15D Wings Invitation Code: ${params.accessCode}`,
    text: `Hello ${params.operatorName}, your 15D Wings OCC invitation code is ${params.accessCode} (valid until ${params.expiresAt.slice(0, 10)}).${inviteLink ? `\nRegister here: ${inviteLink}` : ''}`,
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
     <p><strong>${escapeHtml(params.invitedBy)}</strong> invited you to join <strong>${escapeHtml(params.organisationName)}</strong> on 15D Wings OCC as <strong>${escapeHtml(params.role)}</strong>.</p>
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
    subject: `15D Wings OCC — Team Invitation for ${params.organisationName}`,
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
    'Reset your 15D Wings OCC password',
    `<p>Hello ${escapeHtml(params.fullName)},</p>
     <p>We received a request to reset your password. Enter this recovery code in the sign-in screen:</p>
     <div style="background:#09090D;border:1px solid rgba(251,191,36,0.4);border-radius:10px;padding:14px 18px;font-family:monospace;font-size:18px;color:#FFFFFF;letter-spacing:1px;margin:14px 0;">${escapeHtml(params.resetToken)}</div>
     ${
       resetLink
         ? `<p><a href="${escapeHtml(resetLink)}" style="display:inline-block;background:#D97706;color:#FFFFFF;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:bold;">Reset Password</a></p>`
         : ''
     }
     <p style="font-size:12px;color:#94A3B8;">If you did not request this, you can safely ignore this email.</p>`,
  );

  return dispatchGasEmail({
    to: params.to,
    subject: '15D Wings OCC — Password Reset Instructions',
    text: `Hello ${params.fullName}, your password reset code is: ${params.resetToken}${resetLink ? `\nReset link: ${resetLink}` : ''}`,
    html,
    template: 'PASSWORD_RESET',
  });
}
