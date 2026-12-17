import { AsyncLocalStorage } from 'node:async_hooks';
import { httpServerHandler, type WorkerFetchHandler } from 'cloudflare:node';
import { createOccApp } from '../server/app.ts';
import { setDocumentIntelligenceBinding } from '../server/services/documentIntelligence.ts';
import { initPersistence, persistStoreNow } from '../server/services/persistence.ts';
import { store } from '../server/store.ts';
import { getSupabaseAdmin } from '../server/services/supabase.ts';
import { assessMissionIntelligence } from '../server/services/missionIntelligence.ts';
import { runMissionAmlScreenings } from '../server/services/missionAmlMonitoring.ts';
import { dispatchMtlegNotificationOutbox } from '../server/services/mtlegOutbox.ts';
import type { CloudflareExecutionContext, OccWorkerEnv } from './types.ts';

const WORKER_LOGICAL_PORT = 3000;

const requestContextStorage = new AsyncLocalStorage<CloudflareExecutionContext>();
let latestExecutionContext: CloudflareExecutionContext | null = null;
let persistenceInitPromise: Promise<void> | null = null;

function syncBindingsToProcessEnv(cfEnv: OccWorkerEnv): void {
  const keys: Array<keyof OccWorkerEnv> = [
    'NODE_ENV',
    'APP_URL',
    'MTLEG_PUBLIC_URL',
    'MTLEG_VAT_RATE',
    'MTLEG_PROCESSING_RATE_BANK_TRANSFER',
    'MTLEG_USD_PER_NGN',
    'MTLEG_ICC_NOTIFICATION_EMAILS',
    'MTLEG_ICC_WORKSPACE_URL',
    'MTLEG_STRATEGIC_AUTHORITY_NOTIFICATION_EMAILS',
    'MTLEG_STRATEGIC_AUTHORITY_WORKSPACE_URL',
    'MTLEG_PAYMENT_INSTRUCTIONS_USD',
    'MTLEG_PAYMENT_INSTRUCTIONS_NGN',
    'MTLEG_PAYMENT_INSTRUCTIONS_USDT',
    'SUPABASE_URL',
    'SUPABASE_STORAGE_BUCKET',
    'VITE_SUPABASE_URL',
    'VITE_SUPABASE_PUBLISHABLE_KEY',
    'AIRFIELD_WORKER_URL',
    'ALLOW_SANDBOX_MODE',
    'OCC_SEED_DEMO',
    'SUPABASE_SERVICE_ROLE_KEY',
    'GEMINI_API_KEY',
    'OPEN_METEO_BASE_URL',
    'GAS_MAIL_WEBHOOK_URL',
    'GAS_WEBHOOK_URL',
    'MAIL_GAS_URL',
    'GAS_MAIL_URL',
    'GAS_LINK',
    'GAS_URL',
    'GAS_MAIL_SECRET',
    'OCC_SESSION_SECRET',
    'OCC_MFA_ENCRYPTION_KEY',
    'OCC_FILE_SIGNING_SECRET',
    'OCC_ADMIN_API_KEY',
    'DOJAH_EASYONBOARD_URL_TEMPLATE',
    'DOJAH_APP_ID',
    'DOJAH_API_KEY',
    'DOJAH_AML_ENVIRONMENT',
    'DOJAH_AML_SCREENING_URL',
    'DOJAH_AML_SCREENING_VALIDITY_DAYS',
  ];

  for (const key of keys) {
    const value = cfEnv[key];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        process.env[key] = trimmed;
      }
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
  async scheduled(
    controller: { scheduledTime: number; cron: string },
    env: OccWorkerEnv,
    ctx: CloudflareExecutionContext,
  ): Promise<void> {
    void ctx;
    syncBindingsToProcessEnv(env);
    setDocumentIntelligenceBinding(env.DOCUMENT_INTELLIGENCE);
    if ((env as unknown as { NODE_ENV?: string }).NODE_ENV !== 'production') {
      console.info('[15D OCC] Mission Intelligence scheduler skipped outside production.');
      return;
    }
    try {
      await ensurePersistenceReady();
      const client = getSupabaseAdmin();
      if (!client) throw new Error('Supabase service-role client is unavailable to the Mission Intelligence scheduler.');

      // Rescreen only the latest AML clearances that have expired, plus provider
      // requests left pending beyond their lease window. The DB RPC excludes
      // terminal missions and duplicate historical screening versions.
      try {
        const {data: dueAmlMissions, error: dueAmlError} = await client.rpc(
          'list_due_mission_aml_rescreen_missions',
          {p_limit: 40},
        );
        if (dueAmlError) throw dueAmlError;
        let processedAmlMissions = 0;
        for (const item of dueAmlMissions || []) {
          try {
            await runMissionAmlScreenings(client, item.mission_id, {
              actorId: 'SYSTEM_AML_RESCREEN_SCHEDULER',
            });
            processedAmlMissions += 1;
          } catch (error) {
            console.error('[15D OCC] Scheduled AML rescreen failed for a mission.', {
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
        if (processedAmlMissions > 0) {
          console.info('[15D OCC] Scheduled AML rescreen pass completed.', {
            missions_processed: processedAmlMissions,
          });
        }
      } catch (error) {
        console.error('[15D OCC] Scheduled AML rescreen discovery failed; due cases remain held.', {
          message: error instanceof Error ? error.message : String(error),
        });
      }

      try {
        const mtlegMail = await dispatchMtlegNotificationOutbox(client, 40);
        if (mtlegMail.claimed > 0) {
          console.info('[15D MTLEG] Scheduled notification outbox processed.', mtlegMail);
        }
      } catch (error) {
        console.error('[15D MTLEG] Scheduled notification outbox failed; queued messages remain retryable.', {
          message: error instanceof Error ? error.message : String(error),
        });
      }

      const now = controller.scheduledTime || Date.now();
      const dueMissions = store.missions
        .filter((mission) =>
          mission.status === 'ACCEPTED' &&
          Boolean(mission.assigned_aircraft_id) &&
          typeof mission.operating_window_start === 'string' &&
          mission.operating_window_start.includes('T') &&
          /(?:Z|[+-]\d{2}:\d{2})$/i.test(mission.operating_window_start),
        )
        .map((mission) => ({
          mission,
          departureMs: Date.parse(mission.operating_window_start),
        }))
        .filter((item) => Number.isFinite(item.departureMs) && item.departureMs > now)
        .map((item) => ({ ...item, hoursRemaining: (item.departureMs - now) / 3600000 }))
        .filter((item) => item.hoursRemaining <= 48)
        .sort((a, b) => a.hoursRemaining - b.hoursRemaining);

      for (const item of dueMissions) {
        const checkpoint: 'T48' | 'T24' | 'T6' =
          item.hoursRemaining <= 6 ? 'T6' : item.hoursRemaining <= 24 ? 'T24' : 'T48';
        const checkpointEvent = `MISSION_INTELLIGENCE_${checkpoint}_COMPLETED`;
        const existing = await client.from('mission_operations_log')
          .select('id')
          .eq('organisation_id', item.mission.organisation_id)
          .eq('mission_id', item.mission.id)
          .eq('event_type', checkpointEvent)
          .limit(1)
          .maybeSingle();
        if (existing.error) {
          console.error('[15D OCC] Mission Intelligence checkpoint lookup failed.', {
            mission: item.mission.mission_reference,
            checkpoint,
            message: existing.error.message,
          });
          continue;
        }
        if (existing.data) continue;

        const aircraft = store.aircraft.find((record) =>
          record.id === item.mission.assigned_aircraft_id &&
          record.organisation_id === item.mission.organisation_id,
        );
        if (!aircraft) continue;

        try {
          await assessMissionIntelligence({
            organisationId: item.mission.organisation_id,
            actorId: 'SYSTEM_MISSION_INTELLIGENCE_SCHEDULER',
            requestId: `mission-intelligence-${checkpoint.toLowerCase()}-${item.mission.id}-${Math.floor(item.departureMs)}`,
            mission: item.mission,
            aircraft,
            checkpoint,
          });
        } catch (error) {
          console.error('[15D OCC] Scheduled Mission Intelligence checkpoint failed.', {
            mission: item.mission.mission_reference,
            checkpoint,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } catch (error) {
      console.error('[15D OCC] Mission Intelligence scheduler could not initialise.', {
        cron: controller.cron,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  async fetch(
    request: Request,
    env: OccWorkerEnv,
    ctx: CloudflareExecutionContext,
  ): Promise<Response> {
    syncBindingsToProcessEnv(env);
    setDocumentIntelligenceBinding(env.DOCUMENT_INTELLIGENCE);
    latestExecutionContext = ctx;

    const url = new URL(request.url);
    const isApiRoute =
      url.pathname.startsWith('/v1/') || url.pathname.startsWith('/api/');
    const isPublicMtlegPage =
      url.pathname === '/empty-legs' || url.pathname.startsWith('/empty-legs/') ||
      url.pathname === '/sitemap.xml' || url.pathname === '/robots.txt' ||
      url.pathname.startsWith('/mtleg/offer/');

    // Distribute built SPA/static assets on GET/HEAD requests outside API routes
    if (!isApiRoute && !isPublicMtlegPage && (request.method === 'GET' || request.method === 'HEAD')) {
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return new Response('Static asset binding (ASSETS) is not configured.', {
        status: 500,
      });
    }

    try {
      await ensurePersistenceReady();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      console.error('[15D OCC] Persistence initialisation failed; API request blocked.', {
        path: url.pathname,
        message,
        stack,
        supabaseUrlConfigured: Boolean(process.env.SUPABASE_URL),
        serviceRoleKeyConfigured: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY),
        nodeEnv: process.env.NODE_ENV || 'unset',
      });
      return new Response(JSON.stringify({
        success: false,
        error: {
          code: 'OCC_PERSISTENCE_UNAVAILABLE',
          message: 'Operator services are temporarily unavailable because durable persistence could not be initialised.',
        },
      }), {
        status: 503,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
    return requestContextStorage.run(ctx, () => invokeNodeBridge(request, env, ctx));
  },
};
