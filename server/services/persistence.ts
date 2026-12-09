import fs from 'node:fs/promises';
import path from 'node:path';
import { store, syncDocumentExpirations } from '../store.ts';
import {
  ensurePrivateStorageBucket,
  getSupabaseAdmin,
  isSupabaseConfigured,
} from './supabase.ts';

const LOCAL_FALLBACK_SNAPSHOT = path.resolve(process.cwd(), '.occ_runtime_state.json');

interface SerializedOccState {
  schema_version: number;
  updated_at: string;
  accessCodes: typeof store.accessCodes;
  users: typeof store.users;
  sessions: typeof store.sessions;
  memberships: typeof store.memberships;
  organisations: typeof store.organisations;
  documentRequirements: typeof store.documentRequirements;
  documents: typeof store.documents;
  crewDocuments: typeof store.crewDocuments;
  operatorAircraftAuthorizations: typeof store.operatorAircraftAuthorizations;
  documentIntelligenceEvents: typeof store.documentIntelligenceEvents;
  documentExpirations: typeof store.documentExpirations;
  bases: typeof store.bases;
  aircraft: typeof store.aircraft;
  personnel: typeof store.personnel;
  integrityEvents: typeof store.integrityEvents;
  integrityDisputes: typeof store.integrityDisputes;
  kycApplications: typeof store.kycApplications;
  financialProducts: typeof store.financialProducts;
  financialAccounts: typeof store.financialAccounts;
  payoutDestinations: typeof store.payoutDestinations;
  missions: typeof store.missions;
  missionPayouts: typeof store.missionPayouts;
  withdrawals: typeof store.withdrawals;
  ledgerEntries: typeof store.ledgerEntries;
  notifications: typeof store.notifications;
  webhooks: typeof store.webhooks;
  auditEvents: typeof store.auditEvents;
  revokedSessionIds: string[];
  idempotencyCache: Array<[string, { payloadHash: string; status: number; body: unknown }]>;
  processedWebhookEvents: string[];
  internalContexts: typeof store.internalContexts;
}

const referenceDocumentRequirements = structuredClone(store.documentRequirements);

let persistenceStatus = {
  supabaseConfigured: false,
  supabaseConnected: false,
  schemaReady: false,
  storageReady: false,
  lastPersistedAt: null as string | null,
  lastError: null as string | null,
};

let persistTimer: NodeJS.Timeout | null = null;
let persistInFlight: Promise<void> | null = null;

export function getPersistenceDiagnostics() {
  return { ...persistenceStatus };
}

export function clearDemoEntitiesForProduction(): void {
  store.accessCodes = [];
  store.users = [];
  store.sessions = [];
  store.memberships = [];
  store.organisations = [];
  store.documents = [];
  store.crewDocuments = [];
  store.operatorAircraftAuthorizations = [];
  store.documentIntelligenceEvents = [];
  store.documentExpirations = [];
  store.bases = [];
  store.aircraft = [];
  store.personnel = [];
  store.integrityEvents = [];
  store.integrityDisputes = [];
  store.kycApplications = [];
  store.financialAccounts = [];
  store.payoutDestinations = [];
  store.missions = [];
  store.missionPayouts = [];
  store.withdrawals = [];
  store.ledgerEntries = [];
  store.notifications = [];
  store.webhooks = [];
  store.auditEvents = [];
  store.revokedSessionIds = new Set<string>();
  store.idempotencyCache = new Map();
  store.processedWebhookEvents = new Set<string>();
  store.internalContexts = {};
  store.documentRequirements = structuredClone(referenceDocumentRequirements);
  store.financialProducts = [];
}

function serializeStore(): SerializedOccState {
  return {
    schema_version: 1,
    updated_at: new Date().toISOString(),
    accessCodes: store.accessCodes,
    users: store.users,
    sessions: store.sessions,
    memberships: store.memberships,
    organisations: store.organisations,
    documentRequirements: store.documentRequirements,
    documents: store.documents,
    crewDocuments: store.crewDocuments,
    operatorAircraftAuthorizations: store.operatorAircraftAuthorizations,
    documentIntelligenceEvents: store.documentIntelligenceEvents,
    documentExpirations: store.documentExpirations,
    bases: store.bases,
    aircraft: store.aircraft,
    personnel: store.personnel,
    integrityEvents: store.integrityEvents,
    integrityDisputes: store.integrityDisputes,
    kycApplications: store.kycApplications,
    financialProducts: store.financialProducts,
    financialAccounts: store.financialAccounts,
    payoutDestinations: store.payoutDestinations,
    missions: store.missions,
    missionPayouts: store.missionPayouts,
    withdrawals: store.withdrawals,
    ledgerEntries: store.ledgerEntries,
    notifications: store.notifications,
    webhooks: store.webhooks,
    auditEvents: store.auditEvents,
    revokedSessionIds: Array.from(store.revokedSessionIds),
    idempotencyCache: Array.from(store.idempotencyCache.entries()).slice(-200),
    processedWebhookEvents: Array.from(store.processedWebhookEvents).slice(-500),
    internalContexts: store.internalContexts,
  };
}

function hydrateStore(data: Partial<SerializedOccState>): void {
  store.accessCodes = Array.isArray(data.accessCodes) ? data.accessCodes : [];
  store.users = Array.isArray(data.users) ? data.users : [];
  store.sessions = Array.isArray(data.sessions) ? data.sessions : [];
  store.memberships = Array.isArray(data.memberships) ? data.memberships : [];
  store.organisations = Array.isArray(data.organisations) ? data.organisations : [];
  store.documentRequirements =
    Array.isArray(data.documentRequirements) && data.documentRequirements.length > 0
      ? data.documentRequirements
      : structuredClone(referenceDocumentRequirements);
  store.documents = Array.isArray(data.documents) ? data.documents : [];
  store.crewDocuments = Array.isArray(data.crewDocuments) ? data.crewDocuments : [];
  store.operatorAircraftAuthorizations = Array.isArray(data.operatorAircraftAuthorizations)
    ? data.operatorAircraftAuthorizations
    : [];
  store.documentIntelligenceEvents = Array.isArray(data.documentIntelligenceEvents)
    ? data.documentIntelligenceEvents
    : [];
  store.documentExpirations = Array.isArray(data.documentExpirations)
    ? data.documentExpirations
    : [];
  store.bases = Array.isArray(data.bases) ? data.bases : [];
  store.aircraft = Array.isArray(data.aircraft) ? data.aircraft : [];
  store.personnel = Array.isArray(data.personnel) ? data.personnel : [];
  store.integrityEvents = Array.isArray(data.integrityEvents) ? data.integrityEvents : [];
  store.integrityDisputes = Array.isArray(data.integrityDisputes) ? data.integrityDisputes : [];
  store.kycApplications = Array.isArray(data.kycApplications) ? data.kycApplications : [];
  store.financialProducts =
    Array.isArray(data.financialProducts) && data.financialProducts.length > 0
      ? data.financialProducts
      : structuredClone(referenceFinancialProducts);
  store.financialAccounts = Array.isArray(data.financialAccounts) ? data.financialAccounts : [];
  store.payoutDestinations = Array.isArray(data.payoutDestinations) ? data.payoutDestinations : [];
  store.missions = Array.isArray(data.missions) ? data.missions : [];
  store.missionPayouts = Array.isArray(data.missionPayouts) ? data.missionPayouts : [];
  store.withdrawals = Array.isArray(data.withdrawals) ? data.withdrawals : [];
  store.ledgerEntries = Array.isArray(data.ledgerEntries) ? data.ledgerEntries : [];
  store.notifications = Array.isArray(data.notifications) ? data.notifications : [];
  store.webhooks = Array.isArray(data.webhooks) ? data.webhooks : [];
  store.auditEvents = Array.isArray(data.auditEvents) ? data.auditEvents : [];
  store.revokedSessionIds = new Set(Array.isArray(data.revokedSessionIds) ? data.revokedSessionIds : []);
  store.idempotencyCache = new Map(Array.isArray(data.idempotencyCache) ? data.idempotencyCache : []);
  store.processedWebhookEvents = new Set(
    Array.isArray(data.processedWebhookEvents) ? data.processedWebhookEvents : [],
  );
  store.internalContexts = data.internalContexts || {};
  syncDocumentExpirations();
}

async function syncNormalizedTables(): Promise<void> {
  const client = getSupabaseAdmin();
  if (!client || !persistenceStatus.schemaReady) return;

  const checkedUpsert = async (table: string, rows: unknown[]) => {
    const { error } = await client.from(table as any).upsert(rows as any);
    if (error) throw new Error(`OCC normalized persistence failed for ${table}: ${error.message}`);
  };

  try {
    if (store.organisations.length > 0) {
      await checkedUpsert('organisations',
        store.organisations.map((o) => ({
          id: o.id,
          uuid: o.uuid,
          legal_name: o.legal_name,
          trading_name: o.trading_name,
          registration_number: o.registration_number,
          incorporation_country: o.incorporation_country,
          business_email: o.business_email,
          aoc_number: o.aoc_number,
          standing: o.standing,
          closure_status: o.closure_status,
          payload: o,
          updated_at: o.updated_at,
        })),
      );
    }

    if (store.users.length > 0) {
      await checkedUpsert('operator_users',
        store.users.map((u) => ({
          id: u.id,
          email: u.email,
          full_name: u.full_name,
          password_hash: u.password_hash,
          email_verified: u.email_verified,
          mfa_enabled: u.mfa_enabled,
          is_platform_admin: Boolean(u.is_platform_admin),
          payload: {
            first_name: u.first_name,
            last_name: u.last_name,
            phone: u.phone,
            onboarding_email: u.onboarding_email,
            auth_source: u.auth_source,
            password_configured: u.password_configured,
            created_at: u.created_at,
          },
          created_at: u.created_at,
        })),
      );
    }

    if (store.memberships.length > 0) {
      await checkedUpsert('organisation_memberships',
        store.memberships.map((m) => ({
          id: m.id,
          user_id: m.user_id,
          organisation_id: m.organisation_id,
          role: m.role,
          status: m.status,
          created_at: m.created_at,
        })),
      );
    }

    // OCC operator invitations are owned by public.operator_access_codes.
    // Never mirror them into the legacy public.access_codes table.


    if (store.documents.length > 0) {
      await checkedUpsert('operator_documents',
        store.documents.map((d) => ({
          id: d.id,
          organisation_id: d.organisation_id,
          scope: d.scope,
          stakeholder_type: d.stakeholder_type,
          stakeholder_id: d.stakeholder_id,
          document_type: d.document_type,
          title: d.title,
          document_number: d.document_number,
          expires_at: d.expires_at,
          aircraft_id: d.aircraft_id,
          aircraft_uuid: d.aircraft_uuid,
          status: d.status,
          authenticity_status: d.authenticity_status,
          current_version: d.current_version,
          latest_event_id: d.latest_event_id || null,
          payload: d,
          updated_at: d.updated_at,
        })),
      );
    }

    if (store.crewDocuments.length > 0) {
      await checkedUpsert('crew_documents',
        store.crewDocuments.map((c) => ({
          id: c.id,
          organisation_id: c.organisation_id,
          stakeholder_type: c.stakeholder_type,
          stakeholder_id: c.stakeholder_id,
          document_type: c.document_type,
          title: c.title,
          document_number: c.document_number,
          expires_at: c.expires_at,
          status: c.status,
          authenticity_status: c.authenticity_status,
          current_version: c.current_version,
          latest_event_id: c.latest_event_id,
          payload: c,
          updated_at: c.updated_at,
        })),
      );
    }

    if (store.documentIntelligenceEvents.length > 0) {
      await checkedUpsert('document_intelligence_events',
        store.documentIntelligenceEvents.slice(0, 200).map((e) => ({
          event_id: e.event_id,
          operator_id: e.operator_id,
          scope: e.scope,
          stakeholder_type: e.stakeholder_type,
          stakeholder_id: e.stakeholder_id,
          target_record_id: e.target_record_id,
          declared_doc_type: e.declared_doc_type,
          extracted_doc_type: e.extracted_doc_type,
          validation_decision: e.validation_decision,
          authenticity_status: e.authenticity_status,
          persistence_status: e.persistence_status,
          r2_storage_key: e.r2_storage_key,
          payload: {
            extraction_status: e.extraction_status,
            structured_extraction: e.structured_extraction,
            field_matches: e.field_matches,
            validation_reasons: e.validation_reasons,
            created_at: e.created_at,
          },
          created_at: e.created_at,
        })),
      );
    }

    if (store.aircraft.length > 0) {
      await checkedUpsert('aircraft',
        store.aircraft.map((a) => ({
          id: a.id,
          uuid: a.uuid,
          organisation_id: a.organisation_id,
          registration: a.registration,
          model: a.model,
          authorisation_status: a.authorisation_status,
          maintenance_status: a.maintenance_status,
          payload: a,
          updated_at: a.updated_at,
        })),
      );
    }

    if (store.missions.length > 0) {
      await checkedUpsert('missions',
        store.missions.map((m) => ({
          id: m.id,
          organisation_id: m.organisation_id,
          mission_reference: m.mission_reference,
          status: m.status,
          assigned_aircraft_id: m.assigned_aircraft_id,
          payload: m,
          updated_at: m.updated_at,
        })),
      );
    }
  } catch (error) {
    // A snapshot is not a substitute for the normalized identity and authorisation
    // records used by login and request guards. Fail closed so callers cannot
    // retire invitations or report successful persistence while those writes fail.
    throw error;
  }
}

export async function persistStoreNow(): Promise<void> {
  // A concurrent caller must wait for the active snapshot write, then write
  // again using the latest in-memory state. Returning early here allowed
  // registration to retire an invitation before its account snapshot existed.
  if (persistInFlight) {
    await persistInFlight;
    return persistStoreNow();
  }

  const operation = (async () => {
    const snapshot = serializeStore();
    const client = getSupabaseAdmin();
    if (client) {
      const { error } = await client
        .from('occ_state_snapshots')
        .upsert({
          id: 'primary',
          schema_version: snapshot.schema_version,
          payload: snapshot,
          updated_at: snapshot.updated_at,
        });

      if (!error) {
        persistenceStatus.supabaseConnected = true;
        persistenceStatus.schemaReady = true;
        persistenceStatus.lastPersistedAt = snapshot.updated_at;
        persistenceStatus.lastError = null;
        await syncNormalizedTables();
        return;
      }
      persistenceStatus.lastError = error.message;
      persistenceStatus.schemaReady = false;
    }

    if (process.env.NODE_ENV === 'production') {
      throw new Error(client ? 'OCC Supabase snapshot persistence failed: ' + (persistenceStatus.lastError || 'unknown database error') : 'OCC production persistence requires SUPABASE_SERVICE_ROLE_KEY.');
    }
    await fs.writeFile(LOCAL_FALLBACK_SNAPSHOT, JSON.stringify(snapshot), 'utf8');
    persistenceStatus.lastPersistedAt = snapshot.updated_at;
  })();

  persistInFlight = operation;
  try {
    await operation;
  } catch (err) {
    persistenceStatus.lastError = err instanceof Error ? err.message : 'Persistence failed';
    if (process.env.NODE_ENV === 'production') throw err;
  } finally {
    if (persistInFlight === operation) persistInFlight = null;
  }
}

export function schedulePersist(): void {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void persistStoreNow();
  }, 150);
}

export async function initPersistence(): Promise<void> {
  const seedDemo = process.env.NODE_ENV !== 'production' && process.env.OCC_SEED_DEMO === 'true';
  persistenceStatus.supabaseConfigured = isSupabaseConfigured();

  const client = getSupabaseAdmin();
  if (!client && process.env.NODE_ENV === 'production') {
    throw new Error('OCC production startup blocked: SUPABASE_SERVICE_ROLE_KEY is not configured.');
  }
  if (client) {
    try {
      const storageOk = await ensurePrivateStorageBucket();
      persistenceStatus.storageReady = storageOk;

      const { data, error } = await client
        .from('occ_state_snapshots')
        .select('payload')
        .eq('id', 'primary')
        .maybeSingle();

      if (!error) {
        persistenceStatus.supabaseConnected = true;
        persistenceStatus.schemaReady = true;
        persistenceStatus.lastError = null;

        if (data?.payload) {
          hydrateStore(data.payload as Partial<SerializedOccState>);
          // The legacy snapshot contains illustrative provider products that are
          // not configured in the live financial-provider registry. Never expose
          // demo catalog entries as bookable production financial products.
          if (process.env.NODE_ENV === 'production' && !seedDemo) {
            store.financialProducts = [];
          }
          console.log('[15D OCC] Hydrated live state from Supabase.');
          return;
        }

        if (!seedDemo) {
          clearDemoEntitiesForProduction();
        }
        await persistStoreNow();
        console.log('[15D OCC] Initialized clean Supabase state snapshot.');
        return;
      }

      persistenceStatus.supabaseConnected = true;
      persistenceStatus.schemaReady = false;
      persistenceStatus.lastError = error.message;
      if (process.env.NODE_ENV === 'production') {
        throw new Error('OCC production startup blocked: Supabase snapshot schema is unavailable: ' + error.message);
      }
      console.warn(
        `[15D OCC] Supabase connected, awaiting schema migration (supabase/schema.sql): ${error.message}`,
      );
    } catch (err) {
      persistenceStatus.lastError = err instanceof Error ? err.message : 'Supabase init error';
      console.error('[15D OCC] Supabase persistence initialisation error:', persistenceStatus.lastError);
    }
  }

  // Local snapshots are development-only. Cloudflare Workers do not provide durable local storage.
  if (process.env.NODE_ENV === 'production') {
    const detail = persistenceStatus.lastError
      ? ` Supabase detail: ${persistenceStatus.lastError}`
      : '';
    throw new Error('OCC production startup blocked: durable Supabase state is unavailable.' + detail);
  }
  try {
    const raw = await fs.readFile(LOCAL_FALLBACK_SNAPSHOT, 'utf8');
    const parsed = JSON.parse(raw) as Partial<SerializedOccState>;
    hydrateStore(parsed);
    console.log('[15D OCC] Hydrated state from local runtime snapshot.');
    return;
  } catch {
    if (!seedDemo) {
      clearDemoEntitiesForProduction();
      console.log('[15D OCC] Started clean zero-hardcoded state (awaiting first-run bootstrap).');
    }
  }
}
