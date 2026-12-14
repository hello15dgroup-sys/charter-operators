import crypto from 'node:crypto';
import { store } from '../store.ts';
import type { AccessCodeRecord } from '../types.ts';
import { getSupabaseAdmin } from './supabase.ts';
import { findExistingAccessCodeClaim } from './authSecurity.ts';

type RawRow = Record<string, unknown>;

export interface AccessCodeMatchResult {
  matched: boolean;
  reason?:
    | 'NOT_FOUND'
    | 'EMAIL_REQUIRED'
    | 'EMAIL_MISMATCH'
    | 'EXPIRED'
    | 'REVOKED'
    | 'ALREADY_REDEEMED'
    | 'EMAIL_UPDATED_USE_NEW_LOGIN';
  record?: AccessCodeRecord;
  existingOrganisationId?: string | null;
  existingUserId?: string | null;
  pendingClaim?: { userId: string; organisationId: string; ormOperatorId: string | null };
  metadata?: {
    operatorName?: string;
    fullName?: string;
    companyName?: string;
    registrationNumber?: string;
    phone?: string;
    originalEmail?: string;
  };
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').toLowerCase();
}

function pickString(row: RawRow, keys: string[]): string {
  for (const key of keys) {
    const val = row[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
    if (typeof val === 'number') {
      return String(val);
    }
  }
  return '';
}

function rowEmail(row: RawRow): string {
  return pickString(row, [
    'email',
    'mail',
    'operator_email',
    'intended_email',
    'user_email',
    'contact_email',
  ]).toLowerCase();
}

function rowCodeCandidates(row: RawRow): string[] {
  const fields = [
    'code',
    'access_code',
    'code_hash',
    'access_code_hash',
    'hash',
    'token',
    'invite_code',
    'auth_code',
  ];
  const values: string[] = [];
  for (const f of fields) {
    const v = row[f];
    if (typeof v === 'string' && v.trim().length > 0) {
      values.push(v.trim());
    }
  }
  return values;
}

function doesCodeMatchRow(row: RawRow, codeInput: string, emailInput?: string): boolean {
  const cleanCode = codeInput.trim();
  if (!cleanCode) return false;

  const candidates = rowCodeCandidates(row);
  if (candidates.length === 0) return false;

  const lower = cleanCode.toLowerCase();
  const upper = cleanCode.toUpperCase();
  const hashVariants = new Set<string>([
    sha256Hex(cleanCode),
    sha256Hex(lower),
    sha256Hex(upper),
  ]);
  if (emailInput) {
    const cleanEmail = emailInput.trim().toLowerCase();
    hashVariants.add(sha256Hex(`${cleanEmail}:${cleanCode}`));
    hashVariants.add(sha256Hex(`${cleanEmail}:${upper}`));
    hashVariants.add(sha256Hex(`${cleanEmail}:${lower}`));
  }

  for (const candidate of candidates) {
    const candLower = candidate.toLowerCase();
    if (candLower === lower) return true;
    if (hashVariants.has(candLower)) return true;
  }
  return false;
}

function isRowRevoked(row: RawRow): boolean {
  const status = pickString(row, ['status', 'state']).toUpperCase();
  if (status === 'REVOKED' || status === 'CANCELLED' || status === 'DISABLED') return true;
  if (row.revoked === true || row.is_revoked === true) return true;
  if (row.is_active === false || row.active === false) return true;
  return false;
}

function isRowExpired(row: RawRow): boolean {
  const status = pickString(row, ['status', 'state']).toUpperCase();
  if (status === 'EXPIRED') return true;
  const expiresAt = pickString(row, ['expires_at', 'expiry', 'valid_until', 'expired_at']);
  if (expiresAt) {
    const ms = new Date(expiresAt).getTime();
    if (!Number.isNaN(ms) && ms < Date.now()) return true;
  }
  return false;
}

function isRowMarkedUsedExternally(row: RawRow): boolean {
  const status = pickString(row, ['status', 'state']).toUpperCase();
  if (status === 'REDEEMED' || status === 'USED' || status === 'CONSUMED') return true;
  if (row.used === true || row.is_used === true || row.redeemed === true) return true;
  if (typeof row.redeemed_at === 'string' && row.redeemed_at.trim().length > 0) return true;
  return false;
}

function normalizeCanonicalCode(row: RawRow, suppliedCode: string): string {
  const plainCode = pickString(row, ['code', 'access_code', 'invite_code', 'token', 'auth_code']);
  return (plainCode || suppliedCode.trim()).toUpperCase();
}

function rowIdentifier(row: RawRow): { column: string; value: string } | null {
  for (const key of ['id', 'uuid', 'code', 'access_code', 'hash', 'code_hash']) {
    const val = row[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return { column: key, value: val.trim() };
    }
    if (typeof val === 'number') {
      return { column: key, value: String(val) };
    }
  }
  return null;
}

export async function lookupOperatorAccessCode(
  codeInput: string,
  emailInput?: string,
): Promise<AccessCodeMatchResult> {
  const cleanCode = codeInput.trim();
  const upperCode = cleanCode.toUpperCase();
  const cleanEmail = emailInput ? emailInput.trim().toLowerCase() : '';

  if (!cleanCode) {
    return { matched: false, reason: 'NOT_FOUND' };
  }

  // 1. Check in-memory/synced OCC store first (handles Control Desk codes and previously synced Supabase rows)
  const localRecord = store.accessCodes.find(
    (c) =>
      c.code.toUpperCase() === upperCode ||
      sha256Hex(c.code) === cleanCode.toLowerCase(),
  );

  // A previous request may have committed the one-time claim but failed before
  // creating the operator records. Resume only when both the original secret
  // and its bound email match the immutable claim.
  const pendingClaim = cleanEmail
    ? await findExistingAccessCodeClaim(cleanCode, cleanEmail)
    : null;
  if (pendingClaim && localRecord && !localRecord.orm_operator_id) {
    localRecord.orm_operator_id = pendingClaim.orm_operator_id;
  }
  if (pendingClaim) {
    // The invitation claim is a recovery checkpoint only until the durable
    // operator identity exists. Once the account row is committed, the
    // invitation is no longer redeemable—even if this Worker isolate has a
    // stale or empty in-memory store.
    const client = getSupabaseAdmin();
    if (client) {
      const { data: durableUser, error: durableUserError } = await client
        .from('operator_users')
        .select('id,email,full_name,email_verified,account_status')
        .eq('id', pendingClaim.user_id)
        .maybeSingle();
      if (durableUserError) throw new Error('Could not verify the claimed operator identity.');
      if (durableUser) {
        const isPendingUnverified =
          !durableUser.email_verified &&
          String(durableUser.account_status || '') === 'EMAIL_VERIFICATION_PENDING';
        if (isPendingUnverified) {
          const { data: verifyTokens, error: tokenLookupError } = await client
            .from('occ_auth_tokens')
            .select('id')
            .eq('user_id', pendingClaim.user_id)
            .eq('purpose', 'EMAIL_VERIFY')
            .limit(1);
          if (!tokenLookupError && (!verifyTokens || verifyTokens.length === 0)) {
            return {
              matched: true,
              record: localRecord || {
                id: `ac_claim_${pendingClaim.organisation_id}`,
                code: upperCode,
                operator_category: 'AIRCRAFT_OPERATOR',
                status: 'REDEEMED',
                intended_email: cleanEmail,
                intended_operator_name: String(durableUser.full_name || 'Airline Operator'),
                issuing_authority_ref: 'ONBOARDING_RECOVERY',
                broker_id: null,
                expires_at: new Date(Date.now() + 86400000).toISOString(),
                redeemed_at: new Date().toISOString(),
                redeemed_by_email: cleanEmail,
                organisation_id: pendingClaim.organisation_id,
                orm_operator_id: pendingClaim.orm_operator_id,
              },
              pendingClaim: { userId: pendingClaim.user_id, organisationId: pendingClaim.organisation_id, ormOperatorId: pendingClaim.orm_operator_id },
            };
          }
        }
        const { data: membership, error: membershipError } = await client
          .from('organisation_memberships')
          .select('organisation_id')
          .eq('user_id', pendingClaim.user_id)
          .eq('organisation_id', pendingClaim.organisation_id)
          .eq('status', 'ACTIVE')
          .maybeSingle();
        if (membershipError) throw new Error('Could not verify the claimed operator membership.');
        const { data: organisation, error: organisationError } = await client
          .from('organisations')
          .select('payload')
          .eq('id', pendingClaim.organisation_id)
          .maybeSingle();
        if (organisationError) throw new Error('Could not verify the claimed operator organisation.');
        const orgPayload = (organisation?.payload || {}) as Record<string, unknown>;
        return {
          matched: true,
          record: localRecord || {
            id: `ac_claim_${pendingClaim.organisation_id}`,
            code: upperCode,
            operator_category: 'AIRCRAFT_OPERATOR',
            status: 'REDEEMED',
            intended_email: cleanEmail,
            intended_operator_name: String(durableUser.full_name || 'Airline Operator'),
            issuing_authority_ref: 'ONBOARDING_RECOVERY',
            broker_id: null,
            expires_at: new Date(Date.now() + 86400000).toISOString(),
            redeemed_at: new Date().toISOString(),
            redeemed_by_email: cleanEmail,
            organisation_id: pendingClaim.organisation_id,
            orm_operator_id: pendingClaim.orm_operator_id,
          },
          existingOrganisationId: membership?.organisation_id || pendingClaim.organisation_id,
          existingUserId: String(durableUser.id),
          metadata: {
            operatorName: String(orgPayload.legal_name || durableUser.full_name || ''),
            fullName: String(durableUser.full_name || ''),
            companyName: String(orgPayload.legal_name || ''),
            registrationNumber: String(orgPayload.registration_number || ''),
            originalEmail: String(durableUser.email || cleanEmail),
          },
        };
      }
      // With Supabase configured, absence of the normalized user row means the
      // earlier registration did not durably complete. Do not let a stale
      // snapshot turn that recoverable claim into a false "already registered".
      return {
        matched: true,
        record: localRecord || {
          id: `ac_claim_${pendingClaim.organisation_id}`,
          code: upperCode,
          operator_category: 'AIRCRAFT_OPERATOR',
          status: 'REDEEMED',
          intended_email: cleanEmail,
          intended_operator_name: 'Airline Operator',
          issuing_authority_ref: 'ONBOARDING_RECOVERY',
          broker_id: null,
          expires_at: new Date(Date.now() + 86400000).toISOString(),
          redeemed_at: new Date().toISOString(),
          redeemed_by_email: cleanEmail,
          organisation_id: pendingClaim.organisation_id,
          orm_operator_id: pendingClaim.orm_operator_id,
        },
        pendingClaim: { userId: pendingClaim.user_id, organisationId: pendingClaim.organisation_id, ormOperatorId: pendingClaim.orm_operator_id },
      };
    }
    const claimedUser = store.users.find((u) => u.id === pendingClaim.user_id);
    if (claimedUser) {
      const membership = store.memberships.find((m) => m.user_id === claimedUser.id && m.role === 'ORG_OWNER');
      return {
        matched: true,
        record: localRecord || {
          id: `ac_claim_${pendingClaim.organisation_id}`,
          code: upperCode,
          operator_category: 'AIRCRAFT_OPERATOR',
          status: 'REDEEMED',
          intended_email: cleanEmail,
          intended_operator_name: claimedUser.full_name,
          issuing_authority_ref: 'ONBOARDING_RECOVERY',
          broker_id: null,
          expires_at: new Date(Date.now() + 86400000).toISOString(),
          redeemed_at: new Date().toISOString(),
          redeemed_by_email: cleanEmail,
          organisation_id: pendingClaim.organisation_id,

          orm_operator_id: pendingClaim.orm_operator_id,
        },
        existingOrganisationId: membership?.organisation_id || pendingClaim.organisation_id,
        existingUserId: claimedUser.id,
      };
    }
    return {
      matched: true,
      record: localRecord || {
        id: `ac_claim_${pendingClaim.organisation_id}`,
        code: upperCode,
        operator_category: 'AIRCRAFT_OPERATOR',
        status: 'REDEEMED',
        intended_email: cleanEmail,
        intended_operator_name: 'Airline Operator',
        issuing_authority_ref: 'ONBOARDING_RECOVERY',
        broker_id: null,
        expires_at: new Date(Date.now() + 86400000).toISOString(),
        redeemed_at: new Date().toISOString(),
        redeemed_by_email: cleanEmail,
        organisation_id: pendingClaim.organisation_id,

        orm_operator_id: pendingClaim.orm_operator_id,
      },
      pendingClaim: { userId: pendingClaim.user_id, organisationId: pendingClaim.organisation_id, ormOperatorId: pendingClaim.orm_operator_id },
    };
  }

  if (localRecord && !localRecord.orm_operator_id) {
    const client = getSupabaseAdmin();
    if (client) {
      const { data: durableInvitation, error: invitationLookupError } = await client
        .from('operator_access_codes')
        .select('orm_operator_id,expires_at,status,redeemed_at,occ_organisation_id')
        .eq('access_code', upperCode)
        .maybeSingle();
      if (invitationLookupError) throw new Error('Could not verify the invitation ORM identity assignment.');
      if (durableInvitation) {
        localRecord.orm_operator_id = durableInvitation.orm_operator_id ? String(durableInvitation.orm_operator_id) : null;
        localRecord.source = 'SUPABASE_OPERATOR_ACCESS_CODES';
        localRecord.external_row_id = upperCode;
        if (durableInvitation.expires_at) localRecord.expires_at = String(durableInvitation.expires_at);
        if (durableInvitation.occ_organisation_id) localRecord.organisation_id = String(durableInvitation.occ_organisation_id);
        if (durableInvitation.redeemed_at) localRecord.redeemed_at = String(durableInvitation.redeemed_at);
        if (durableInvitation.status === 'REDEEMED' || durableInvitation.redeemed_at) localRecord.status = 'REDEEMED';
        else if (durableInvitation.status === 'REVOKED') localRecord.status = 'REVOKED';
        else if (durableInvitation.status === 'EXPIRED') localRecord.status = 'EXPIRED';
      }
    }
  }

  if (localRecord) {
    if (localRecord.status === 'REVOKED') {
      return { matched: false, reason: 'REVOKED', record: localRecord };
    }
    if (
      localRecord.status === 'EXPIRED' ||
      new Date(localRecord.expires_at).getTime() < Date.now()
    ) {
      localRecord.status = 'EXPIRED';
      return { matched: false, reason: 'EXPIRED', record: localRecord };
    }

    // If this code has already activated an organisation in OCC:
    if (localRecord.status === 'REDEEMED' && localRecord.organisation_id) {
      const ownerMembership = store.memberships.find(
        (m) => m.organisation_id === localRecord.organisation_id && m.role === 'ORG_OWNER',
      );
      const ownerUser = ownerMembership
        ? store.users.find((u) => u.id === ownerMembership.user_id)
        : undefined;
      const org = store.organisations.find((o) => o.id === localRecord.organisation_id);

      if (ownerUser) {
        if (!cleanEmail) {
          return { matched: false, reason: 'EMAIL_REQUIRED', record: localRecord };
        }
        // If operator has already changed their email away from the original onboarding mail,
        // prevent authenticating with the superseded onboarding email.
        if (ownerUser.email.toLowerCase() !== cleanEmail) {
          if (
            localRecord.intended_email &&
            localRecord.intended_email.toLowerCase() === cleanEmail
          ) {
            return {
              matched: false,
              reason: 'EMAIL_UPDATED_USE_NEW_LOGIN',
              record: localRecord,
            };
          }
          return { matched: false, reason: 'EMAIL_MISMATCH', record: localRecord };
        }
        return {
          matched: true,
          record: localRecord,
          existingOrganisationId: localRecord.organisation_id,
          existingUserId: ownerUser.id,
          metadata: {
            operatorName: org?.legal_name || localRecord.intended_operator_name,
            fullName: ownerUser.full_name,
            companyName: org?.legal_name,
            registrationNumber: org?.registration_number,
            phone: ownerUser.phone,
            originalEmail: localRecord.intended_email || ownerUser.email,
          },
        };
      }
      return { matched: false, reason: 'ALREADY_REDEEMED', record: localRecord };
    }

    // Unused ISSUED code in store.accessCodes
    if (localRecord.intended_email) {
      if (!cleanEmail) {
        return { matched: false, reason: 'EMAIL_REQUIRED', record: localRecord };
      }
      if (localRecord.intended_email.toLowerCase() !== cleanEmail) {
        return { matched: false, reason: 'EMAIL_MISMATCH', record: localRecord };
      }
    }

    return {
      matched: true,
      record: localRecord,
      metadata: {
        operatorName: localRecord.intended_operator_name,
        companyName: localRecord.intended_operator_name,
        originalEmail: localRecord.intended_email || cleanEmail || undefined,
      },
    };
  }

  // 2. Query live Supabase table `public.operator_access_codes`
  const client = getSupabaseAdmin();
  if (!client) {
    return { matched: false, reason: 'NOT_FOUND' };
  }

  try {
    const { data, error } = await client
      .from('operator_access_codes')
      .select('*')
      .limit(1000);

    if (error || !Array.isArray(data)) {
      return { matched: false, reason: 'NOT_FOUND' };
    }

    const rows = data as RawRow[];
    // Match by code (plaintext or hash variants)
    const codeMatches = rows.filter((r) => doesCodeMatchRow(r, cleanCode, cleanEmail || undefined));
    if (codeMatches.length === 0) {
      return { matched: false, reason: 'NOT_FOUND' };
    }

    // Prefer a row whose email also matches if multiple exist
    let matchedRow = cleanEmail
      ? codeMatches.find((r) => rowEmail(r) === cleanEmail) || codeMatches[0]
      : codeMatches[0];

    const expectedEmail = rowEmail(matchedRow);
    if (expectedEmail) {
      if (!cleanEmail) {
        return { matched: false, reason: 'EMAIL_REQUIRED' };
      }
      if (expectedEmail !== cleanEmail) {
        return { matched: false, reason: 'EMAIL_MISMATCH' };
      }
    }

    if (isRowRevoked(matchedRow)) {
      return { matched: false, reason: 'REVOKED' };
    }
    if (isRowExpired(matchedRow)) {
      return { matched: false, reason: 'EXPIRED' };
    }

    const canonicalCode = normalizeCanonicalCode(matchedRow, cleanCode);
    const idInfo = rowIdentifier(matchedRow);
    const expiresAtRaw = pickString(matchedRow, ['expires_at', 'expiry', 'valid_until']);
    const expiresAt =
      expiresAtRaw && !Number.isNaN(new Date(expiresAtRaw).getTime())
        ? new Date(expiresAtRaw).toISOString()
        : new Date(Date.now() + 90 * 86400_000).toISOString();

    const operatorName =
      pickString(matchedRow, [
        'operator_name',
        'company_name',
        'legal_name',
        'organisation_name',
        'airline_name',
        'intended_operator_name',
        'full_name',
        'name',
      ]) || 'Airline Operator';
    const fullName =
      pickString(matchedRow, ['full_name', 'contact_name', 'name', 'operator_name']) || '';
    const registrationNumber = pickString(matchedRow, [
      'registration_number',
      'reg_number',
      'company_reg_no',
    ]);
    const phone = pickString(matchedRow, ['phone', 'contact_phone', 'business_phone']);

    // Check if an existing user/org already claimed this row before (e.g. if store wasn't cached by code string)
    const existingRedeemed = store.accessCodes.find(
      (c) => idInfo && c.external_row_id === idInfo.value,
    );
    if (existingRedeemed && existingRedeemed.organisation_id) {
      const ownerMembership = store.memberships.find(
        (m) => m.organisation_id === existingRedeemed.organisation_id && m.role === 'ORG_OWNER',
      );
      const ownerUser = ownerMembership
        ? store.users.find((u) => u.id === ownerMembership.user_id)
        : undefined;
      if (ownerUser) {
        if (cleanEmail && ownerUser.email.toLowerCase() !== cleanEmail) {
          return {
            matched: false,
            reason: 'EMAIL_UPDATED_USE_NEW_LOGIN',
            record: existingRedeemed,
          };
        }
        return {
          matched: true,
          record: existingRedeemed,
          existingOrganisationId: existingRedeemed.organisation_id,
          existingUserId: ownerUser.id,
          metadata: {
            operatorName,
            fullName: ownerUser.full_name,
            originalEmail: expectedEmail || cleanEmail,
          },
        };
      }
    }

    if (isRowMarkedUsedExternally(matchedRow) && !existingRedeemed) {
      // Only block if it wasn't simply pre-issued without an OCC workspace yet
      // Check if an existing user with expectedEmail already exists in OCC
      const existingUser = expectedEmail
        ? store.users.find((u) => u.email.toLowerCase() === expectedEmail)
        : undefined;
      if (!existingUser) {
        return { matched: false, reason: 'ALREADY_REDEEMED' };
      }
    }

    const mirroredRecord: AccessCodeRecord = {
      id: `ac_supa_${idInfo ? idInfo.value.slice(0, 12) : crypto.randomUUID().slice(0, 8)}`,
      code: canonicalCode,
      operator_category: 'AIRCRAFT_OPERATOR',
      status: 'ISSUED',
      intended_email: expectedEmail || cleanEmail || null,
      intended_operator_name: operatorName,
      issuing_authority_ref: 'ONBOARDING_SUPABASE',
      broker_id: null,
      expires_at: expiresAt,
      redeemed_at: null,
      redeemed_by_email: null,
      organisation_id: null,
      source: 'SUPABASE_OPERATOR_ACCESS_CODES',
      external_row_id: idInfo?.value || null,
    };
    store.accessCodes.unshift(mirroredRecord);

    return {
      matched: true,
      record: mirroredRecord,
      metadata: {
        operatorName,
        fullName,
        companyName: operatorName,
        registrationNumber,
        phone,
        originalEmail: expectedEmail || cleanEmail,
      },
    };
  } catch {
    return { matched: false, reason: 'NOT_FOUND' };
  }
}

export async function syncExternalAccessCodeRedemption(
  record: AccessCodeRecord,
  organisationId: string,
  email: string,
): Promise<void> {
  if (record.source !== 'SUPABASE_OPERATOR_ACCESS_CODES' || !record.external_row_id) {
    return;
  }
  const client = getSupabaseAdmin();
  if (!client) return;

  try {
    const { data } = await client
      .from('operator_access_codes')
      .select('*')
      .limit(1000);
    if (!Array.isArray(data)) return;

    const match = (data as RawRow[]).find((r) => {
      const id = rowIdentifier(r);
      return id?.value === record.external_row_id;
    });
    if (!match || isRowMarkedUsedExternally(match)) return;

    const idInfo = rowIdentifier(match);
    if (!idInfo) return;

    const patch: Record<string, unknown> = {};
    if ('status' in match) patch.status = 'REDEEMED';
    if ('used' in match) patch.used = true;
    if ('is_used' in match) patch.is_used = true;
    if ('redeemed' in match) patch.redeemed = true;
    if ('redeemed_at' in match) patch.redeemed_at = new Date().toISOString();
    if ('redeemed_by_email' in match) patch.redeemed_by_email = email;
    if ('organisation_id' in match) patch.organisation_id = organisationId;
    if ('occ_organisation_id' in match) patch.occ_organisation_id = organisationId;

    if (Object.keys(patch).length > 0) {
      await client
        .from('operator_access_codes')
        .update(patch)
        .eq(idInfo.column, idInfo.value);
    }
  } catch {
    // Non-fatal: external table might be read-only or use custom triggers
  }
}

export async function syncExternalAccessCodeEmailChange(
  organisationId: string,
  newEmail: string,
): Promise<void> {
  const client = getSupabaseAdmin();
  if (!client) return;

  const linkedCodes = store.accessCodes.filter(
    (c) =>
      c.organisation_id === organisationId &&
      c.source === 'SUPABASE_OPERATOR_ACCESS_CODES' &&
      c.external_row_id,
  );
  if (linkedCodes.length === 0) return;

  try {
    const { data } = await client
      .from('operator_access_codes')
      .select('*')
      .limit(1000);
    if (!Array.isArray(data)) return;

    for (const ac of linkedCodes) {
      const match = (data as RawRow[]).find((r) => rowIdentifier(r)?.value === ac.external_row_id);
      if (!match) continue;
      const idInfo = rowIdentifier(match);
      if (!idInfo) continue;

      const patch: Record<string, unknown> = {};
      if ('redeemed_by_email' in match) patch.redeemed_by_email = newEmail;
      if ('email' in match) patch.email = newEmail;
      else if ('mail' in match) patch.mail = newEmail;
      else if ('operator_email' in match) patch.operator_email = newEmail;
      else if ('intended_email' in match) patch.intended_email = newEmail;

      if (Object.keys(patch).length > 0) {
        await client
          .from('operator_access_codes')
          .update(patch)
          .eq(idInfo.column, idInfo.value);
      }
    }
  } catch {
    // Non-fatal
  }
}

export async function listSupabaseOperatorAccessCodes(): Promise<AccessCodeRecord[]> {
  const client = getSupabaseAdmin();
  if (!client) return [];

  try {
    const { data, error } = await client
      .from('operator_access_codes')
      .select('*')
      .limit(250);
    if (error || !Array.isArray(data)) return [];

    return (data as RawRow[]).map((r, idx) => {
      const idInfo = rowIdentifier(r);
      const email = rowEmail(r) || null;
      const code =
        pickString(r, ['code', 'access_code', 'invite_code', 'token', 'auth_code']) ||
        pickString(r, ['code_hash', 'access_code_hash', 'hash']) ||
        `HASH-${idx + 1}`;
      const operatorName =
        pickString(r, [
          'operator_name',
          'company_name',
          'legal_name',
          'organisation_name',
          'intended_operator_name',
          'full_name',
        ]) || 'Supabase Onboarding Invite';
      const expiresAtRaw = pickString(r, ['expires_at', 'expiry', 'valid_until']);
      const expiresAt =
        expiresAtRaw && !Number.isNaN(new Date(expiresAtRaw).getTime())
          ? new Date(expiresAtRaw).toISOString()
          : new Date(Date.now() + 90 * 86400_000).toISOString();

      let status: AccessCodeRecord['status'] = 'ISSUED';
      if (isRowRevoked(r)) status = 'REVOKED';
      else if (isRowExpired(r)) status = 'EXPIRED';
      else if (isRowMarkedUsedExternally(r)) status = 'REDEEMED';

      return {
        id: `ac_supa_${idInfo ? idInfo.value.slice(0, 12) : idx}`,
        code,
        operator_category: 'AIRCRAFT_OPERATOR',
        status,
        intended_email: email,
        intended_operator_name: operatorName,
        issuing_authority_ref: 'ONBOARDING_SUPABASE',
        broker_id: null,
        expires_at: expiresAt,
        redeemed_at: pickString(r, ['redeemed_at']) || null,
        redeemed_by_email: pickString(r, ['redeemed_by_email']) || null,
        organisation_id: pickString(r, ['occ_organisation_id', 'organisation_id']) || null,
        orm_operator_id: pickString(r, ['orm_operator_id']) || null,
        source: 'SUPABASE_OPERATOR_ACCESS_CODES',
        external_row_id: idInfo?.value || null,
      };
    });
  } catch {
    return [];
  }
}
