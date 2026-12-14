import { getSupabaseAdmin } from './supabase.ts';
import { randomNumericCode, sha256Hex } from './workerCrypto.ts';

export type AuthTokenPurpose = 'EMAIL_VERIFY' | 'PASSWORD_RESET' | 'EMAIL_CHANGE';

function clientOrThrow() {
  const client = getSupabaseAdmin();
  if (!client) throw new Error('Durable OCC authentication storage is unavailable.');
  return client;
}

function normalizeAuthCode(rawToken: string): string {
  return String(rawToken || '').replace(/\s+/g, '').trim();
}

export async function createAuthToken(
  userId: string,
  purpose: AuthTokenPurpose,
  metadata: Record<string, unknown> = {},
  ttlSeconds = 60 * 60,
): Promise<string> {
  const client = clientOrThrow();
  const digits = purpose === 'PASSWORD_RESET' ? 8 : 6;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
  const { error: revokeError } = await client.from('occ_auth_tokens')
    .update({ consumed_at: now.toISOString() })
    .eq('user_id', userId).eq('purpose', purpose).is('consumed_at', null);
  if (revokeError) throw new Error('Could not invalidate previous authentication token.');

  for (let attempt = 0; attempt < 6; attempt++) {
    const token = randomNumericCode(digits);
    const tokenHash = await sha256Hex(token);
    const { error } = await client.from('occ_auth_tokens').insert({
      user_id: userId, purpose, token_hash: tokenHash, expires_at: expiresAt, metadata,
    });
    if (!error) return token;
    if (error.code === '23505') continue;
    throw new Error('Could not create authentication token: ' + error.message);
  }
  throw new Error('Could not allocate a unique authentication code. Please try again.');
}

export async function consumeAuthToken(
  token: string,
  purpose: AuthTokenPurpose,
): Promise<{ user_id: string; metadata: Record<string, unknown> } | null> {
  const cleaned = normalizeAuthCode(token);
  if (!cleaned || cleaned.length > 256) return null;
  const client = clientOrThrow();
  const tokenHash = await sha256Hex(cleaned);
  const { data, error } = await client.rpc('occ_consume_auth_token', {
    p_token_hash: tokenHash, p_purpose: purpose,
  });
  if (error) throw new Error('Authentication token verification is unavailable.');
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.user_id) return null;
  return { user_id: String(row.user_id), metadata: (row.metadata || {}) as Record<string, unknown> };
}

export async function consumeEmailVerificationToken(
  token: string,
  email = '',
): Promise<{ user_id: string; metadata: Record<string, unknown> } | null> {
  const cleaned = normalizeAuthCode(token);
  if (!cleaned || cleaned.length > 256) return null;
  const client = clientOrThrow();
  const tokenHash = await sha256Hex(cleaned);
  const { data, error } = await client.rpc('occ_consume_email_verification_token', {
    p_token_hash: tokenHash,
    p_email: email.trim().toLowerCase(),
  });
  if (error) throw new Error('Email verification authority is unavailable.');
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.user_id) return null;
  return { user_id: String(row.user_id), metadata: (row.metadata || {}) as Record<string, unknown> };
}

export async function enforceAuthRateLimit(
  scope: string,
  identity: string,
  ip: string,
  maxAttempts: number,
  windowSeconds: number,
  blockSeconds: number,
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const client = clientOrThrow();
  const bucketKey = await sha256Hex([scope, identity.trim().toLowerCase(), ip.trim()].join(':'));
  const { data, error } = await client.rpc('occ_check_auth_rate_limit', {
    p_bucket_key: bucketKey,
    p_max_attempts: maxAttempts,
    p_window_seconds: windowSeconds,
    p_block_seconds: blockSeconds,
  });
  if (error) throw new Error('Authentication rate-limit service is unavailable.');
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) throw new Error('Authentication rate-limit service returned no decision.');
  return { allowed: Boolean(row.allowed), retryAfterSeconds: Number(row.retry_after_seconds || 0) };
}

export function requestIp(req: { headers: Record<string, unknown> }): string {
  const raw = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || '';
  return String(raw).split(',')[0].trim().slice(0, 64) || 'unknown';
}

export async function claimAccessCode(
  code: string, userId: string, organisationId: string, email: string, upstream = false, ormOperatorId: string | null = null,
): Promise<boolean> {
  const client = clientOrThrow();
  const codeHash = await sha256Hex(code.trim().toUpperCase());
  const { data, error } = upstream
    ? await client.rpc('occ_claim_operator_access_code', {
        p_code_hash: codeHash, p_code: code.trim(), p_user_id: userId,
        p_organisation_id: organisationId, p_email: email,
      })
    : await client.rpc('occ_claim_access_code', {
        p_code_hash: codeHash, p_user_id: userId, p_organisation_id: organisationId, p_email: email,
        p_orm_operator_id: ormOperatorId,
      });
  if (error) throw new Error('Access-code redemption authority is unavailable: ' + error.message);
  return data === true;
}


export interface ExistingAccessCodeClaim {
  user_id: string;
  organisation_id: string;
  email: string;
  orm_operator_id: string | null;
}

/**
 * Finds a previously committed claim for the same secret invitation and email.
 * This is used only to resume an interrupted onboarding transaction; it never
 * permits a different email or a different invitation to inherit the claim.
 */
export async function findExistingAccessCodeClaim(
  code: string,
  email: string,
): Promise<ExistingAccessCodeClaim | null> {
  const client = clientOrThrow();
  const codeHash = await sha256Hex(code.trim().toUpperCase());
  const normalizedEmail = email.trim().toLowerCase();
  const { data, error } = await client
    .from('occ_access_code_claims')
    .select('user_id, organisation_id, email, orm_operator_id')
    .eq('code_hash', codeHash)
    .eq('email', normalizedEmail)
    .order('claimed_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error('Could not verify the existing invitation claim.');
  if (!data?.user_id || !data?.organisation_id) return null;
  return {
    user_id: String(data.user_id),
    organisation_id: String(data.organisation_id),
    email: String(data.email || '').toLowerCase(),
    orm_operator_id: data.orm_operator_id ? String(data.orm_operator_id) : null,
  };
}

/**
 * Permanently retires the invitation after the operator has established a password.
 * The database keeps only the SHA-256 claim fingerprint and redemption metadata.
 */
export async function finalizeOperatorAccessCode(userId: string, email: string): Promise<boolean> {
  const client = clientOrThrow();
  const { data, error } = await client.rpc('occ_finalize_operator_access_code', {
    p_user_id: userId,
    p_email: email.trim().toLowerCase(),
  });
  if (error) throw new Error('Could not permanently retire the invitation access code.');
  return data === true;
}
