import { AsyncLocalStorage } from 'node:async_hooks';
import { httpServerHandler, type WorkerFetchHandler } from 'cloudflare:node';
import { createOccApp } from '../server/app.ts';
import { initPersistence, persistStoreNow } from '../server/services/persistence.ts';
import type { CloudflareExecutionContext, OccWorkerEnv } from './types.ts';

const WORKER_LOGICAL_PORT = 3000;

const requestContextStorage = new AsyncLocalStorage<CloudflareExecutionContext>();
let latestExecutionContext: CloudflareExecutionContext | null = null;
let persistenceInitPromise: Promise<void> | null = null;

function syncBindingsToProcessEnv(cfEnv: OccWorkerEnv): void {
  const keys: Array<keyof OccWorkerEnv> = [
    'NODE_ENV',
    'APP_URL',
    'SUPABASE_URL',
    'SUPABASE_STORAGE_BUCKET',
    'VITE_SUPABASE_URL',
    'VITE_SUPABASE_PUBLISHABLE_KEY',
    'DOC_INTELLIGENCE_WORKER_URL',
    'DOC_INTELLIGENCE_WORKER_TOKEN',
    'AIRFIELD_WORKER_URL',
    'ALLOW_SANDBOX_MODE',
    'OCC_SEED_DEMO',
    'SUPABASE_SERVICE_ROLE_KEY',
    'GEMINI_API_KEY',
    'GAS_MAIL_WEBHOOK_URL',
    'GAS_MAIL_SECRET',
    'OCC_SESSION_SECRET',
    'OCC_MFA_ENCRYPTION_KEY',
    'OCC_FILE_SIGNING_SECRET',
    'OCC_ADMIN_API_KEY',
  ];

  for (const key of keys) {
    const value = cfEnv[key];
    if (typeof value === 'string' && value.length > 0) {
      process.env[key] = value;
    }
  }
}

async function ensurePersistenceReady(): Promise<void> {
  if (!persistenceInitPromise) {
    persistenceInitPromise = initPersistence().catch((err) => {
      persistenceInitPromise = null;
      throw err;
    });
  }
  await persistenceInitPromise;
}

const app = createOccApp({
  onMutateSuccess: () => {
    const persistPromise = persistStoreNow();
    const ctx = requestContextStorage.getStore() ?? latestExecutionContext;
    if (ctx) {
      ctx.waitUntil(persistPromise);
    }
  },
});

app.listen(WORKER_LOGICAL_PORT);

const nodeBridge = httpServerHandler<OccWorkerEnv>({ port: WORKER_LOGICAL_PORT }) as
  | WorkerFetchHandler<OccWorkerEnv>
  | ((
      request: Request,
      env: OccWorkerEnv,
      ctx: CloudflareExecutionContext,
    ) => Promise<Response>);

async function invokeNodeBridge(
  request: Request,
  env: OccWorkerEnv,
  ctx: CloudflareExecutionContext,
): Promise<Response> {
  if (typeof nodeBridge === 'function') {
    return nodeBridge(request, env, ctx);
  }
  return nodeBridge.fetch(request, env, ctx);
}

export default {
  async fetch(
    request: Request,
    env: OccWorkerEnv,
    ctx: CloudflareExecutionContext,
  ): Promise<Response> {
    syncBindingsToProcessEnv(env);
    latestExecutionContext = ctx;

    const url = new URL(request.url);
    const isApiRoute =
      url.pathname.startsWith('/v1/') || url.pathname.startsWith('/api/');

    // Distribute built SPA/static assets on GET/HEAD requests outside API routes
    if (!isApiRoute && (request.method === 'GET' || request.method === 'HEAD')) {
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return new Response('Static asset binding (ASSETS) is not configured.', {
        status: 500,
      });
    }

    await ensurePersistenceReady();
    return requestContextStorage.run(ctx, () => invokeNodeBridge(request, env, ctx));
  },
};
