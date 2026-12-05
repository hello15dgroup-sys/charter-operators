import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export const SUPABASE_URL = (
  process.env.SUPABASE_URL ||
  process.env.VITE_SUPABASE_URL ||
  'https://mhplukffgcxiorpfunyy.supabase.co'
).trim();

export const SUPABASE_BUCKET = (
  process.env.SUPABASE_STORAGE_BUCKET || 'occ-documents'
).trim();

let cachedAdminClient: SupabaseClient | null = null;
let bucketChecked = false;

export function getSupabaseServiceKey(): string {
  return (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    process.env.SUPABASE_SERVICE_KEY ||
    ''
  ).trim();
}

export function isSupabaseConfigured(): boolean {
  const key = getSupabaseServiceKey();
  return Boolean(SUPABASE_URL && key.length > 10);
}

export function getSupabaseAdmin(): SupabaseClient | null {
  const serviceKey = getSupabaseServiceKey();
  if (!SUPABASE_URL || !serviceKey) {
    return null;
  }
  if (!cachedAdminClient) {
    cachedAdminClient = createClient(SUPABASE_URL, serviceKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });
  }
  return cachedAdminClient;
}

export async function ensurePrivateStorageBucket(): Promise<boolean> {
  const client = getSupabaseAdmin();
  if (!client) return false;
  if (bucketChecked) return true;

  try {
    const { data: buckets, error: listErr } = await client.storage.listBuckets();
    if (listErr) {
      return false;
    }
    const exists = (buckets || []).some((b) => b.id === SUPABASE_BUCKET || b.name === SUPABASE_BUCKET);
    if (!exists) {
      const { error: createErr } = await client.storage.createBucket(SUPABASE_BUCKET, {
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
      .from(SUPABASE_BUCKET)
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
      .from(SUPABASE_BUCKET)
      .download(storageKey);
    if (error || !data) return null;
    const arrayBuf = await data.arrayBuffer();
    return Buffer.from(arrayBuf);
  } catch {
    return null;
  }
}
