import express, { type Express } from 'express';
import { requireOperatorAuth } from './auth.ts';
import { adminRouter, missionIntegrityRouter } from './routes/admin.ts';
import { requireIccServiceAuth, requireIccStaffAuth } from './iccAuth.ts';
import { requireIccGovernanceAuth } from './iccGovernanceAuth.ts';
import {
  analyzeCentralEndpointHandler,
  handleRequiredSingleFileUpload,
} from './routes/documents.ts';
import { getOperatorAuthConfig, operatorRouter } from './routes/operator.ts';
import { schedulePersist } from './services/persistence.ts';
import { missionIntelligenceRouter } from './routes/missionIntelligence.ts';
import { verificationRouter } from './routes/verification.ts';
import { iccComplianceRouter } from './routes/iccCompliance.ts';
import { iccEmptyLegsRouter } from './routes/iccEmptyLegs.ts';
import { publicMtlegRouter } from './routes/publicMtleg.ts';
import { principalConfirmationRouter } from './routes/principalConfirmation.ts';

export interface CreateOccAppOptions {
  onMutateSuccess?: () => void;
  ensureReady?: () => Promise<void>;
}

export function createOccApp(options: CreateOccAppOptions = {}): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: false, limit: '32kb' }));

  if (options.ensureReady) {
    const ensureReady = options.ensureReady;
    app.use(['/v1', '/api'], async (_req, _res, next) => {
      try {
        await ensureReady();
        next();
      } catch (err) {
        next(err);
      }
    });
  }

  const onMutateSuccess = options.onMutateSuccess ?? (() => schedulePersist());

  // Persist every successful mutation across operator, admin, and document routes
  app.use(['/v1/operator', '/v1/admin', '/v1/documents', '/v1/icc/compliance', '/v1/internal/icc/compliance', '/v1/icc/empty-legs'], (req, res, next) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) || (req.method === 'GET' && req.path.includes('/manual-review/') && req.path.endsWith('/file'))) {
      res.on('finish', () => {
        if (res.statusCode < 400) {
          onMutateSuccess();
        }
      });
    }
    next();
  });

  // Public, one-time principal confirmation links are bearer-token scoped and do not require broker login.
  app.use('/v1/principal-confirmation', principalConfirmationRouter);

  // Public, server-rendered MTLEG opportunity pages and customer interest intake.
  app.use(publicMtlegRouter);

  // Central Document Intelligence Worker integration endpoint (authenticated & tenant-isolated)
  app.post(
    '/v1/documents/analyze',
    requireOperatorAuth,
    handleRequiredSingleFileUpload,
    analyzeCentralEndpointHandler,
  );

  // ICC Mission Integrity API uses dedicated Supabase Auth + public.admin role verification.
  // It is intentionally separate from OCC organisation membership and platform-admin credentials.
  app.use('/v1/icc/mission-integrity', requireIccStaffAuth, missionIntegrityRouter);
  app.use('/v1/icc/compliance', requireIccStaffAuth, iccComplianceRouter);
  app.use('/v1/internal/icc/compliance', requireIccServiceAuth, iccComplianceRouter);
  app.use('/v1/icc/empty-legs', requireIccGovernanceAuth, iccEmptyLegsRouter);

  // 15D Platform Control Desk API (for Access Codes, Approvals, Missions & Settlement)
  app.use('/v1/admin', adminRouter);

  // Shared public runtime configuration endpoint. Both OCC hostnames serve this same Worker.
  // Keep this response aligned with /v1/operator/auth/config; it contains readiness flags only.
  app.get('/api/config', getOperatorAuthConfig);

  // Mission Intelligence is authenticated independently and mounted before the general operator router.
  app.use('/v1/verification', verificationRouter);

  app.use('/v1/operator/mission-intelligence', missionIntelligenceRouter);

  // Controlled Airline Operator API
  app.use('/v1/operator', operatorRouter);

  return app;
}
