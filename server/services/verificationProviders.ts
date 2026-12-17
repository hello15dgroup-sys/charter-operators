import type { SupabaseClient } from '@supabase/supabase-js';

export interface VerificationProviderRoute {
  id: string;
  provider_id: string;
  priority: number;
  jurisdiction_code: string;
  configuration: Record<string, unknown>;
  verification_providers: {
    id: string;
    provider_code: string;
    display_name: string;
    adapter_key: string;
    provider_status: string;
    environment: string;
  };
}

export async function selectVerificationProvider(
  admin: SupabaseClient,
  capabilityCode: string,
  jurisdictionCode: string,
): Promise<VerificationProviderRoute | null> {
  const { data, error } = await admin
    .from('verification_provider_capabilities')
    .select('id,provider_id,priority,jurisdiction_code,configuration,verification_providers!inner(id,provider_code,display_name,adapter_key,provider_status,environment)')
    .eq('capability_code', capabilityCode)
    .eq('capability_status', 'ACTIVE')
    .lte('effective_from', new Date().toISOString())
    .or('effective_until.is.null,effective_until.gt.' + new Date().toISOString())
    .in('jurisdiction_code', [jurisdictionCode, 'GLOBAL'])
    .order('priority', { ascending: true })
    .limit(20);

  if (error) throw new Error('VERIFICATION_PROVIDER_ROUTING_FAILED');
  const routes = (data || []) as unknown as VerificationProviderRoute[];
  return routes
    .filter((route) => route.verification_providers?.provider_status === 'ACTIVE')
    .sort((a, b) => {
      const aSpecific = a.jurisdiction_code === jurisdictionCode ? 0 : 1;
      const bSpecific = b.jurisdiction_code === jurisdictionCode ? 0 : 1;
      return aSpecific - bSpecific || a.priority - b.priority;
    })[0] || null;
}

export function createDojahEasyOnboardUrl(
  template: string | undefined,
  referenceId: string,
): string | null {
  const configured = String(template || '').trim();
  if (!configured) return null;

  let url: URL;
  try {
    url = new URL(configured.replaceAll('{reference_id}', encodeURIComponent(referenceId)));
  } catch {
    throw new Error('DOJAH_WIDGET_URL_CONFIGURATION_INVALID');
  }

  // Widget type and widget ID are copied from the configured Dojah dashboard flow.
  // This adapter only binds our opaque reference and does not guess provider parameters.
  if (url.protocol !== 'https:' || url.hostname !== 'identity.dojah.io') {
    throw new Error('DOJAH_WIDGET_URL_HOST_NOT_ALLOWED');
  }
  url.searchParams.set('reference_id', referenceId);
  return url.toString();
}

export interface VerificationLaunchResult {
  ready: boolean;
  launchUrl: string | null;
  providerReference: string | null;
  sessionReference: string | null;
}

/**
 * Provider launch adapter boundary. Routing remains registry-driven by capability
 * and jurisdiction; provider-specific protocol details live here, not in routes.
 * Adding another provider requires a dedicated adapter implementation and its
 * own credentials/configuration, never a guessed URL or shared Dojah payload.
 */
export function launchVerificationProvider(
  provider: Pick<VerificationProviderRoute['verification_providers'], 'provider_code' | 'adapter_key'>,
  input: { referenceId: string; capabilityCode: string; dojahWidgetUrlTemplate?: string },
): VerificationLaunchResult {
  switch (provider.adapter_key) {
    case 'DOJAH_EASYONBOARD': {
      if (input.capabilityCode !== 'IDENTITY_DOCUMENT_VERIFICATION') {
        return { ready: false, launchUrl: null, providerReference: null, sessionReference: null };
      }
      const launchUrl = createDojahEasyOnboardUrl(input.dojahWidgetUrlTemplate, input.referenceId);
      return {
        ready: Boolean(launchUrl),
        launchUrl,
        providerReference: launchUrl ? input.referenceId : null,
        sessionReference: launchUrl ? 'DOJAH_EASYONBOARD' : null,
      };
    }
    default:
      return {
        ready: false,
        launchUrl: null,
        providerReference: null,
        sessionReference: null,
      };
  }
}

export function makeVerificationReference(): string {
  return '15DW-' + crypto.randomUUID().replaceAll('-', '').slice(0, 20).toUpperCase();
}
