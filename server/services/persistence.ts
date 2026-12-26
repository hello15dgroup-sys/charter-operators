import fs from 'node:fs/promises';
import path from 'node:path';
import { store, syncDocumentExpirations } from '../store.ts';
import {
  ensurePrivateStorageBucket,
  getSupabaseAdmin,
  isSupabaseConfigured,
} from './supabase.ts';

const LOCAL_FALLBACK_SNAPSHOT = path.resolve(process.cwd(), '.occ_runtime_state.json');

const referenceDocumentRequirements = structuredClone(store.documentRequirements);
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
  const persistedRequirements = Array.isArray(data.documentRequirements) ? data.documentRequirements : [];
  const persistedRequirementsById = new Map(persistedRequirements.map((item) => [item.id, item]));
  const canonicalRequirementIds = new Set(referenceDocumentRequirements.map((item) => item.id));
  // Preserve durable administrative settings, but apply current code-owned
  // evidence fields and add new requirements to snapshots created by older versions.
  store.documentRequirements = [
    ...structuredClone(referenceDocumentRequirements).map((reference) => {
      const persisted = persistedRequirementsById.get(reference.id);
      return {
        ...reference,
        ...(persisted || {}),
        required_fields: reference.required_fields || persisted?.required_fields || [],
        requires_aviation_document:
          reference.requires_aviation_document ?? persisted?.requires_aviation_document ?? true,
      };
    }),
    ...persistedRequirements.filter((item) => !canonicalRequirementIds.has(item.id)),
  ];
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
  store.financialProducts = Array.isArray(data.financialProducts) ? data.financialProducts : [];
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

  const normalizeIsoDate = (raw: unknown, fallback: string): string => {
    const str = String(raw || '').trim().slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(str) ? str : fallback;
  };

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
          orm_operator_id: o.orm_operator_id || null,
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
          account_status: u.account_status || (u.email_verified ? 'ACTIVE' : 'EMAIL_VERIFICATION_PENDING'),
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
      await checkedUpsert('operator_document_records',
        store.documents.map((d) => ({
          id: d.id,
          organisation_id: d.organisation_id,
          scope: d.scope,
          stakeholder_type: d.stakeholder_type,
          stakeholder_id: d.stakeholder_id,
          document_type: d.document_type,
          title: d.title,
          issuing_authority: d.issuing_authority,
          issuer_country: d.issuer_country,
          document_number: d.document_number,
          issued_at: normalizeIsoDate(d.issued_at, normalizeIsoDate(d.updated_at, new Date().toISOString().slice(0, 10))),
          expires_at: normalizeIsoDate(d.expires_at, '2099-12-31'),
          aircraft_id: d.aircraft_id,
          aircraft_uuid: d.aircraft_uuid || null,
          status: d.status,
          authenticity_status: d.authenticity_status,
          current_version: d.current_version,
          rejection_reason: d.rejection_reason,
          latest_event_id: d.latest_event_id || null,
          latest_intelligence: d.latest_intelligence || null,
          versions: d.versions || [],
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
          id: e.event_id,
          event_id: e.event_id,
          idempotency_key: e.idempotency_key,
          request_id: e.request_id,
          scope: e.scope,
          stakeholder_type: e.stakeholder_type,
          stakeholder_id: e.stakeholder_id,
          operator_id: e.operator_id,
          mission_id: e.mission_id,
          fleet_id: e.fleet_id,
          workflow: e.workflow,
          doc_type: e.declared_doc_type,
          original_filename: e.original_filename,
          mime_type: e.mime_type,
          size_bytes: e.file_size,
          storage_provider: 'cloudflare-r2',
          storage_key: e.r2_storage_key,
          extraction_provider: e.extraction_provider,
          extraction_model: e.extraction_model,
          extraction_status: e.extraction_status,
          extracted_document_type: e.extracted_doc_type,
          extracted_document_subtype: null,
          is_document: e.is_document ?? null,
          is_expected_document_type: e.is_expected_document_type ?? null,
          is_aviation_document: e.is_aviation_document ?? null,
          extraction_confidence: e.extraction_confidence,
          extracted_language: e.extracted_language ?? null,
          raw_text: e.raw_ocr_text,
          freeform_description: e.freeform_description ?? null,
          structured_data: e.structured_extraction || {},
          visual_observations: e.visual_observations ?? [],
          unreadable_or_uncertain: e.unreadable_or_uncertain ?? [],
          validation_decision: e.validation_decision,
          authenticity_status: e.authenticity_status,
          field_matches: e.field_matches,
          validation_reasons: e.validation_reasons,
          validation_note: null,
          verification_result: e.verification_result ?? {},
          entered_details: e.entered_details ?? {},
          validation_context: e.validation_context ?? {},
          raw_api_response: e.raw_api_response ?? null,
          persistence_status: e.persistence_status,
          created_at: e.created_at,
          updated_at: e.created_at,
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
          orm_fleet_aircraft_id: (a as typeof a & { orm_fleet_aircraft_id?: string }).orm_fleet_aircraft_id || null,
          authorisation_status: a.authorisation_status,
          maintenance_status: a.maintenance_status,
          payload: a,
          updated_at: a.updated_at,
        })),
      );
    }

    if (store.bases.length > 0) {
      await checkedUpsert('operating_bases',
        store.bases.map((base) => ({
          id: base.id,
          organisation_id: base.organisation_id,
          airport_icao: base.airport_icao,
          airport_name: base.airport_name,
          country: base.country,
          status: base.status,
          payload: base,
          updated_at: base.updated_at,
        })),
      );
    }

    if (store.operatorAircraftAuthorizations.length > 0) {
      const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      const durableAuthorizations = store.operatorAircraftAuthorizations.filter((a) =>
        uuidPattern.test(a.id) &&
        uuidPattern.test(a.aircraft_uuid) &&
        Boolean(store.aircraft.find((aircraft) => aircraft.uuid === a.aircraft_uuid)?.orm_fleet_aircraft_id),
      );
      if (durableAuthorizations.length > 0) {
        await checkedUpsert('operator_aircraft_authorizations',
          durableAuthorizations.map((a) => ({
            id: a.id,
            operator_id: store.aircraft.find((aircraft) => aircraft.uuid === a.aircraft_uuid)?.orm_operator_id || a.operator_id,
            aircraft_id: store.aircraft.find((aircraft) => aircraft.uuid === a.aircraft_uuid)!.orm_fleet_aircraft_id!,
            authority_type: a.authority_type === 'OWNED' ? 'OWNER'
              : a.authority_type === 'DRY_LEASE' ? 'LEASE'
              : a.authority_type === 'ACMI_MANAGED' ? 'MANAGEMENT'
              : a.authority_type,
            authority_reference: null,
            verification_status: a.status,
            verified_by: null,
            verified_at: null,
            valid_from: a.valid_from,
            valid_until: a.valid_until || null,
            updated_at: new Date().toISOString(),
          })),
        );
      }
    }

    if (store.personnel.length > 0) {
      await checkedUpsert('operator_personnel',
        store.personnel.map((person) => ({
          id: person.id,
          organisation_id: person.organisation_id,
          full_name: person.full_name,
          role: person.role,
          licence_number: person.licence_number,
          issuing_authority: person.issuing_authority,
          qualifications: person.qualifications,
          medical_valid_until: person.medical_valid_until ? normalizeIsoDate(person.medical_valid_until, '2099-12-31') : null,
          status: person.status,
          documents: person.documents,
          payload: person,
          updated_at: person.updated_at,
        })),
      );
    }

    if (store.missions.length > 0) {
      await checkedUpsert('operator_mission_engagements',
        store.missions.map((mission) => ({
          id: mission.id,
          organisation_id: mission.organisation_id,
          mission_reference: mission.mission_reference,
          status: mission.status,
          payload: mission,
          updated_at: mission.updated_at,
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
      const [storageOk, snapshotRes] = await Promise.all([
        ensurePrivateStorageBucket(),
        client
          .from('occ_state_snapshots')
          .select('payload')
          .eq('id', 'primary')
          .maybeSingle(),
      ]);
      persistenceStatus.storageReady = storageOk;
      const { data, error } = snapshotRes;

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
