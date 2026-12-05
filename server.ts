import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { createServer as createViteServer } from 'vite';
import { requireOperatorAuth } from './server/auth.ts';
import { adminRouter } from './server/routes/admin.ts';
import {
  analyzeCentralEndpointHandler,
  handleRequiredSingleFileUpload,
} from './server/routes/documents.ts';
import { operatorRouter } from './server/routes/operator.ts';
import { initPersistence, schedulePersist } from './server/services/persistence.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 3000;

async function startServer() {
  await initPersistence();

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));

  // Persist every successful mutation across operator, admin, and document routes
  app.use(['/v1/operator', '/v1/admin', '/v1/documents'], (req, res, next) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      res.on('finish', () => {
        if (res.statusCode < 400) {
          schedulePersist();
        }
      });
    }
    next();
  });

  // Central Document Intelligence Worker integration endpoint (authenticated & tenant-isolated)
  app.post(
    '/v1/documents/analyze',
    requireOperatorAuth,
    handleRequiredSingleFileUpload,
    analyzeCentralEndpointHandler,
  );

  // 15D Platform Control Desk API (for Access Codes, Approvals, Missions & Settlement)
  app.use('/v1/admin', adminRouter);

  // Controlled Airline Operator API
  app.use('/v1/operator', operatorRouter);

  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`15D Wings OCC Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start 15D Wings OCC Server:', err);
  process.exit(1);
});
