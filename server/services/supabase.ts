import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export function getSupabaseUrl(): string {
  return (
    process.env.SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    'https://mhplukffgcxiorpfunyy.supabase.co'
  ).trim();
}

export function getSupabaseBucket(): string {
  return (process.env.SUPABASE_STORAGE_BUCKET || 'occ-documents').trim();
}

let cachedAdminClient: SupabaseClient | null = null;
let cachedAdminSignature = '';
let bucketChecked = false;

export function getSupabaseServiceKey(): string {
  return (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    process.env.SUPABASE_SERVICE_KEY ||
    ''
  ).trim();
}

export function getSupabasePublicKey(): string {
  return (
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    'sb_publishable_fmCwwyGOguTjtD7z0CO62Q_6yVE_XDh'
  ).trim();
}

export function isSupabaseConfigured(): boolean {
  const url = getSupabaseUrl();
  const key = getSupabaseServiceKey();
  return Boolean(url && key.length > 10);
}

export function getSupabaseAdmin(): SupabaseClient | null {
  const url = getSupabaseUrl();
  const serviceKey = getSupabaseServiceKey();
  if (!url || !serviceKey) {
    return null;
  }
  const sig = `${url}::${serviceKey}`;
  if (!cachedAdminClient || cachedAdminSignature !== sig) {
    cachedAdminClient = createClient(url, serviceKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });
    cachedAdminSignature = sig;
    bucketChecked = false;
  }
  return cachedAdminClient;
}

export async function ensurePrivateStorageBucket(): Promise<boolean> {
  const client = getSupabaseAdmin();
  if (!client) return false;
  if (bucketChecked) return true;

  const bucketName = getSupabaseBucket();
  try {
    const { data: buckets, error: listErr } = await client.storage.listBuckets();
    if (listErr) {
      return false;
    }
    const exists = (buckets || []).some((b) => b.id === bucketName || b.name === bucketName);
    if (!exists) {
      const { error: createErr } = await client.storage.createBucket(bucketName, {
        public: false,
        fileSizeLimit: 20 * 1024 * 1024,
        allowedMimeTypes: [
          'application/pdf',
          'image/jpeg',
          'image/png',
          'image/webp',
          'image/heic',
          'image/heif',
        ],
      });
      if (createErr) {
        return false;
      }
    }
    bucketChecked = true;
    return true;
  } catch {
    return false;
  }
}

export async function uploadPrivateObject(
  storageKey: string,
  buffer: Buffer,
  mimeType: string,
): Promise<boolean> {
  const client = getSupabaseAdmin();
  if (!client) return false;
  await ensurePrivateStorageBucket();

  try {
    const { error } = await client.storage
      .from(getSupabaseBucket())
      .upload(storageKey, buffer, {
        contentType: mimeType || 'application/octet-stream',
        upsert: true,
      });
    return !error;
  } catch {
    return false;
  }
}

export async function downloadPrivateObject(storageKey: string): Promise<Buffer | null> {
  const client = getSupabaseAdmin();
  if (!client) return null;

  try {
    const { data, error } = await client.storage
      .from(getSupabaseBucket())
      .download(storageKey);
    if (error || !data) return null;
    const arrayBuf = await data.arrayBuffer();
    return Buffer.from(arrayBuf);
  } catch {
    return null;
  }
}
