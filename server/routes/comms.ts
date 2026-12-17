import { Router, type Response } from 'express';
import { createHmac } from 'node:crypto';
import { requireOperatorAuth, type AuthenticatedRequest } from '../auth.ts';

export const commsRouter = Router();

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

commsRouter.post('/assertion', requireOperatorAuth, (req: AuthenticatedRequest, res: Response) => {
  const auth = req.auth;
  const secret = String(process.env.COMMS_ISSUER_SECRET || '').trim();
  if (!auth || !secret || secret.length < 32) {
    res.status(503).json({ success: false, error: { code: 'COMMS_ASSERTION_UNAVAILABLE', message: 'Communications identity assertion is not configured.' } });
    return;
  }
  // ORM identity is the verified operator record linked to this organisation.
  // Do not substitute an organisation UUID or user-selected operator identifier.
  if (!auth.ormOperatorUuid || !auth.ormOperatorCode || auth.organisationId === '__PLATFORM__') {
    res.status(403).json({ success: false, error: { code: 'ORM_IDENTITY_REQUIRED', message: 'This OCC account is not linked to a verified ORM identity.' } });
    return;
  }
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({
    iss: 'occ',
    aud: '15d-comms',
    sub: auth.userId,
    actor_type: 'OCC',
    actor_id: auth.userId,
    org_id: auth.organisationId,
    orm_identity: auth.ormOperatorCode,\n    orm_operator_uuid: auth.ormOperatorUuid,
    iat: now,
    exp: now + 300,
  }));
  const signingInput = `${header}.${payload}`;
  const signature = createHmac('sha256', secret).update(signingInput).digest('base64url');
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, token: `${signingInput}.${signature}`, expires_in: 300 });
});
