import { AsyncLocalStorage } from 'node:async_hooks';
import { httpServerHandler, type WorkerFetchHandler } from 'cloudflare:node';
import { createOccApp } from '../server/app.ts';
import { setDocumentIntelligenceBinding } from '../server/services/documentIntelligence.ts';
import { initPersistence, persistStoreNow } from '../server/services/persistence.ts';
import { store } from '../server/store.ts';
import { getSupabaseAdmin } from '../server/services/supabase.ts';
import { verifySessionToken, ROLE_PERMISSIONS } from '../server/auth.ts';
import { assessMissionIntelligence } from '../server/services/missionIntelligence.ts';
import { setWeatherIntelligenceBinding } from '../server/services/missionIntelligence.ts';
import { dispatchMtlegNotificationOutbox } from '../server/services/mtlegOutbox.ts';
import { dispatchMissionHeartbeatOutbox } from '../server/services/missionHeartbeatOutbox.ts';
import { dispatchGioNotificationOutbox } from '../server/services/gioNotificationOutbox.ts';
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
    'GIO_PORTAL_URL',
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
    'GAS_MAIL_WEBHOOK_URL',
    'GAS_WEBHOOK_URL',
    'MAIL_GAS_URL',
    'GAS_MAIL_URL',
    'GAS_LINK',
    'GAS_URL',
    'GAS_MAIL_SECRET',
    'OMAEP_VAPID_PUBLIC_KEY',
    'OMAEP_VAPID_PRIVATE_KEY',
    'OMAEP_VAPID_SUBJECT',
    'OCC_SESSION_SECRET',
    'COMMS_OCC_PROVISIONING_SECRET',
    'COMMS_OCC_ISSUER_SECRET',
    'OCC_MFA_ENCRYPTION_KEY',
    'OCC_FILE_SIGNING_SECRET',
    'OCC_COMPLIANCE_SHARED_SECRET',
    'OCC_ADMIN_API_KEY',
    'DOJAH_EASYONBOARD_URL_TEMPLATE',
    'DOJAH_APP_ID',
    'DOJAH_API_KEY',
    'DOJAH_KYC_WEBHOOK_SECRET',
    'DOJAH_ENVIRONMENT',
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

function base64Url(value: string): string {
  return btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function signCommsJwt(payload: Record<string, unknown>, secret: string): Promise<string> {
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64Url(JSON.stringify(payload));
  const unsigned = header + '.' + body;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(unsigned)));
  const encodedSignature = btoa(String.fromCharCode(...signature)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  return unsigned + '.' + encodedSignature;
}

async function signProvisioningBody(secret: string, timestamp: string, raw: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('occ.' + timestamp + '.' + raw)));
  return btoa(String.fromCharCode(...signature)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function handleCommsProxy(request: Request, env: OccWorkerEnv): Promise<Response> {
  if (!env.COMMS_SERVICE) return new Response(JSON.stringify({ success: false, error: { code: 'COMMS_SERVICE_NOT_BOUND', message: 'Shared communications service is unavailable.' } }), { status: 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  const issuerSecret = String(env.COMMS_OCC_ISSUER_SECRET || '').trim();
  const provisioningSecret = String(env.COMMS_OCC_PROVISIONING_SECRET || '').trim();
  if (issuerSecret.length < 32 || provisioningSecret.length < 32) return new Response(JSON.stringify({ success: false, error: { code: 'COMMS_CREDENTIALS_NOT_CONFIGURED', message: 'OCC communications signing is not configured.' } }), { status: 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

  const auth = request.headers.get('Authorization') || '';
  const bearer = auth.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (!bearer) return new Response(JSON.stringify({ success: false, error: { code: 'AUTHENTICATION_REQUIRED', message: 'A valid OCC session is required.' } }), { status: 401, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  const session = await verifySessionToken(bearer);
  if (!session) return new Response(JSON.stringify({ success: false, error: { code: 'SESSION_INVALID_OR_EXPIRED', message: 'OCC session has expired or been revoked.' } }), { status: 401, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  if (session.orgId === '__PLATFORM__') return new Response(JSON.stringify({ success: false, error: { code: 'ORM_IDENTITY_REQUIRED', message: 'A platform-only session has no ORM relationship identity.' } }), { status: 403, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

  const db = getSupabaseAdmin();
  if (!db) return new Response(JSON.stringify({ success: false, error: { code: 'IDENTITY_STORE_UNAVAILABLE', message: 'OCC identity storage is unavailable.' } }), { status: 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

  const [{ data: user }, { data: membership }, { data: organisation }] = await Promise.all([
    db.from('operator_users').select('id,account_status,email_verified').eq('id', session.uid).maybeSingle(),
    db.from('organisation_memberships').select('user_id,organisation_id,role').eq('user_id', session.uid).eq('organisation_id', session.orgId).eq('status', 'ACTIVE').maybeSingle(),
    db.from('organisations').select('id,orm_operator_id').eq('id', session.orgId).maybeSingle(),
  ]);
  const rolePermissions = membership ? (ROLE_PERMISSIONS[String(membership.role) as keyof typeof ROLE_PERMISSIONS] || []) : [];
  if (!rolePermissions.includes('VIEW_ORGANISATION')) {
    return new Response(JSON.stringify({ success: false, error: { code: 'COMMS_PERMISSION_DENIED', message: 'Your OCC role does not have permission to access the organisation communications channel.' } }), { status: 403, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  }
  if (!user || user.account_status !== 'ACTIVE' || user.email_verified !== true || !membership || !organisation?.orm_operator_id) {
    return new Response(JSON.stringify({ success: false, error: { code: 'ORM_RELATIONSHIP_UNVERIFIED', message: 'An active verified OCC user and linked ORM identity are required.' } }), { status: 403, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  }
  const { data: orm } = await db.from('operators').select('operator_id').eq('id', organisation.orm_operator_id).maybeSingle();
  const ormIdentity = String(orm?.operator_id || '').trim().toUpperCase();
  if (!/^[A-Z0-9_-]{3,80}$/.test(ormIdentity)) return new Response(JSON.stringify({ success: false, error: { code: 'ORM_IDENTITY_INVALID', message: 'The linked ORM number could not be verified.' } }), { status: 403, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

  // Synchronise only active organisation users whose own role grants
  // VIEW_ORGANISATION. One user's session refresh must never revoke another
  // authorised OCC teammate or silently grant access to a restricted role.
  const { data: activeLinks, error: linksError } = await db.from('organisation_memberships')
    .select('user_id,role').eq('organisation_id', session.orgId).eq('status', 'ACTIVE');
  if (linksError) return new Response(JSON.stringify({ success: false, error: { code: 'ORM_MEMBERSHIP_LOOKUP_FAILED', message: 'OCC organisation membership could not be verified.' } }), { status: 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  const userIds = [...new Set((activeLinks || [])
    .filter((row: any) => (ROLE_PERMISSIONS[String(row.role) as keyof typeof ROLE_PERMISSIONS] || []).includes('VIEW_ORGANISATION'))
    .map((row: any) => String(row.user_id)).filter(Boolean))];
  const { data: activeUsers, error: usersError } = userIds.length
    ? await db.from('operator_users').select('id,email_verified,account_status').in('id', userIds).eq('account_status', 'ACTIVE').eq('email_verified', true)
    : { data: [], error: null };
  if (usersError || !(activeUsers || []).some((row: any) => String(row.id) === session.uid)) return new Response(JSON.stringify({ success: false, error: { code: 'ORM_MEMBERSHIP_LOOKUP_FAILED', message: 'No active verified OCC users were found for this ORM relationship.' } }), { status: 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

  const now = Math.floor(Date.now() / 1000);
  const commsToken = await signCommsJwt({
    iss: 'occ', sub: session.uid, actor_type: 'OCC', actor_id: ormIdentity,
    orm_identity: ormIdentity, org_id: session.orgId, aud: '15d-comms',
    iat: now, exp: now + 300,
  }, issuerSecret);

  const memberships = (activeUsers || []).map((row: any) => ({
    user_id: String(row.id), actor_type: 'OCC', actor_id: ormIdentity, role: 'OCC_OPERATOR',
    can_voice: false, can_video: false, can_screen_share: false,
  }));
  const raw = JSON.stringify({
    conversation_key: 'orm:' + ormIdentity + ':icc-occ',
    scope_type: 'ORM', scope_key: ormIdentity, channel_type: 'ORM_DIRECT',
    memberships,
  });
  const timestamp = String(now);
  const signature = await signProvisioningBody(provisioningSecret, timestamp, raw);
  const provisionResponse = await env.COMMS_SERVICE.fetch(new Request('https://15d-comms.internal/v1/internal/conversations/provision', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-15D-Issuer': 'occ', 'X-15D-Timestamp': timestamp, 'X-15D-Signature': signature },
    body: raw,
  }));
  const provisionResult = await provisionResponse.json().catch(() => ({} as any));
  const roomPermanentlyClosed = provisionResponse.status === 409 &&
    (provisionResult?.error?.code === 'CONVERSATION_CLOSED' || provisionResult?.error === 'CONVERSATION_CLOSED');
  if ((!provisionResponse.ok || !provisionResult?.success) && !roomPermanentlyClosed) {
    return new Response(JSON.stringify({
      success: false,
      error: {
        code: 'ORM_CONVERSATION_PROVISION_FAILED',
        message: provisionResult?.error?.message || provisionResult?.error || 'OCC conversation could not be provisioned.',
        details: {
          upstream_status: provisionResponse.status,
          upstream_code: provisionResult?.error?.code || null,
        },
      },
    }), { status: 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  }

  const incoming = new URL(request.url);
  const target = new URL(request.url);
  target.protocol = 'https:';
  target.host = '15d-comms.internal';
  target.pathname = incoming.pathname.replace(/^\/api\/comms(?=\/|$)/, '/v1');
  if (target.pathname === '/v1/conversations' && request.method === 'GET') target.searchParams.set('scope_type', 'ORM');
  const headers = new Headers(request.headers);
  headers.delete('Origin');
  headers.set('Authorization', 'Bearer ' + commsToken);
  headers.set('X-15D-ORM-Identity', ormIdentity);
  const forwarded = new Request(target.toString(), {
    method: request.method,
    headers,
    body: request.method !== 'GET' && request.method !== 'HEAD' ? request.body : undefined,
    redirect: 'manual',
  });
  return env.COMMS_SERVICE.fetch(forwarded);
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
    setWeatherIntelligenceBinding(env.WEATHER_INTELLIGENCE);
    if ((env as unknown as { NODE_ENV?: string }).NODE_ENV !== 'production') {
      console.info('[15D OCC] Mission Intelligence scheduler skipped outside production.');
      return;
    }
    try {
      await ensurePersistenceReady();
      const client = getSupabaseAdmin();
      if (!client) throw new Error('Supabase service-role client is unavailable to the Mission Intelligence scheduler.');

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

      try {
        const gioMail = await dispatchGioNotificationOutbox(client, 40);
        if (gioMail.claimed > 0) {
          console.info('[15D GIO] Scheduled assignment notification outbox processed.', gioMail);
        }
      } catch (error) {
        console.error('[15D GIO] Scheduled assignment notification outbox failed; queued messages remain retryable.', {
          message: error instanceof Error ? error.message : String(error),
        });
      }

      try {
        const heartbeatMail = await dispatchMissionHeartbeatOutbox(client, 40);
        if (heartbeatMail.claimed > 0) {
          console.info('[15D ORM] Scheduled aircraft availability heartbeat outbox processed.', heartbeatMail);
        }
      } catch (error) {
        console.error('[15D ORM] Aircraft availability heartbeat outbox failed; queued messages remain retryable.', {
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
    setWeatherIntelligenceBinding(env.WEATHER_INTELLIGENCE);
    latestExecutionContext = ctx;

    const url = new URL(request.url);
    if (url.pathname === '/api/omaep/vapid-public-key' && request.method === 'GET') {
      const publicKey = String(env.OMAEP_VAPID_PUBLIC_KEY || '').trim();
      if (!publicKey) {
        return new Response(JSON.stringify({ success: false, error: { code: 'VAPID_PUBLIC_KEY_NOT_CONFIGURED', message: 'Web Push is not configured on this OCC deployment.' } }), {
          status: 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
        });
      }
      return new Response(JSON.stringify({ success: true, public_key: publicKey }), {
        status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' },
      });
    }
    if (url.pathname.startsWith('/api/comms')) return handleCommsProxy(request, env);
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
    const response = await requestContextStorage.run(ctx, () => invokeNodeBridge(request, env, ctx));
    if (!isPublicMtlegPage) return response;

    // Diagnostic header proves the server-rendered MTLEG route reached this Worker
    // instead of being intercepted by the SPA/static-assets fallback.
    const headers = new Headers(response.headers);
    headers.set('X-15D-MTLEG-Route', 'worker');
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
};
