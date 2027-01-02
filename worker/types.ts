export interface CloudflareAssetsBinding {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
}

export interface CloudflareServiceBinding {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
}

export interface CloudflareExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface OccWorkerEnv {
  // Edge static asset distributor declared via [assets] binding = "ASSETS"
  ASSETS: CloudflareAssetsBinding;
  /** Shared internal communications Worker service binding. */
  COMMS_SERVICE: CloudflareServiceBinding;
  /** Private central weather intelligence Worker service binding. */
  WEATHER_INTELLIGENCE?: CloudflareServiceBinding;
  /** Shared HMAC key used only for trusted internal room provisioning. */
  COMMS_OCC_PROVISIONING_SECRET?: string;
  /** Must match the "occ" key in 15d-comms COMMS_ISSUER_KEYS. */
  COMMS_OCC_ISSUER_SECRET?: string;

  // Non-secret runtime variables declared under [vars] in wrangler.toml
  NODE_ENV?: string;
  APP_URL?: string;
  /** HTTPS base URL for the public client MTLEG opportunity page. */
  MTLEG_PUBLIC_URL?: string;
  /** HTTPS root of the authenticated Ground Intelligence / Protocol portal. */
  GIO_PORTAL_URL?: string;
  MTLEG_VAT_RATE?: string;
  MTLEG_PROCESSING_RATE_BANK_TRANSFER?: string;
  MTLEG_USD_PER_NGN?: string;
  MTLEG_ICC_NOTIFICATION_EMAILS?: string;
  MTLEG_ICC_WORKSPACE_URL?: string;
  MTLEG_STRATEGIC_AUTHORITY_NOTIFICATION_EMAILS?: string;
  MTLEG_STRATEGIC_AUTHORITY_WORKSPACE_URL?: string;
  MTLEG_PAYMENT_INSTRUCTIONS_USD?: string;
  MTLEG_PAYMENT_INSTRUCTIONS_NGN?: string;
  MTLEG_PAYMENT_INSTRUCTIONS_USDT?: string;
  SUPABASE_URL?: string;
  SUPABASE_STORAGE_BUCKET?: string;
  VITE_SUPABASE_URL?: string;
  VITE_SUPABASE_PUBLISHABLE_KEY?: string;
  DOCUMENT_INTELLIGENCE?: CloudflareServiceBinding;
  /** Local development compatibility only; production uses DOCUMENT_INTELLIGENCE. */
  DOC_INTELLIGENCE_WORKER_URL?: string;
  AIRFIELD_WORKER_URL?: string;
  ALLOW_SANDBOX_MODE?: string;
  OCC_SEED_DEMO?: string;

  // Encrypted Cloudflare Secrets declared under [secrets] / wrangler secret put
  SUPABASE_SERVICE_ROLE_KEY?: string;
  GEMINI_API_KEY?: string;
  GAS_MAIL_WEBHOOK_URL?: string;
  GAS_WEBHOOK_URL?: string;
  MAIL_GAS_URL?: string;
  GAS_MAIL_URL?: string;
  GAS_LINK?: string;
  GAS_URL?: string;
  GAS_MAIL_SECRET?: string;
  OMAEP_VAPID_PUBLIC_KEY?: string;
  OMAEP_VAPID_PRIVATE_KEY?: string;
  OMAEP_VAPID_SUBJECT?: string;
  OCC_SESSION_SECRET?: string;
  OCC_MFA_ENCRYPTION_KEY?: string;
  OCC_FILE_SIGNING_SECRET?: string;
  OCC_COMPLIANCE_SHARED_SECRET?: string;
  OCC_ADMIN_API_KEY?: string;
  DOJAH_EASYONBOARD_URL_TEMPLATE?: string;
  DOJAH_APP_ID?: string;
  DOJAH_API_KEY?: string;
  DOJAH_KYC_WEBHOOK_SECRET?: string;
  DOJAH_ENVIRONMENT?: string;

}
