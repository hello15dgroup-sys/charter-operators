import { Router, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.ts';
import { sendError, sendSuccess } from '../auth.ts';

import { getSupabaseAdmin } from '../services/supabase.ts';
import { chunkRecipients, sendEmptyLegDistributionEmail } from '../services/emptyLegMailer.ts';

export const iccEmptyLegsRouter = Router();

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DISTRIBUTION_ACTOR = '15D_MTLEG_DISTRIBUTION';

async function collectRecipients(admin: NonNullable<ReturnType<typeof getSupabaseAdmin>>): Promise<{
  recipients: string[];
  sourceCounts: Record<string, number>;
}> {
  const collected: Array<{ email: string; source: string }> = [];

  // Historical mission contacts are the current client ecosystem source.
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await admin.from('missions')
      .select('client_email')
      .not('client_email', 'is', null)
      .range(offset, offset + 999);
    if (error) throw new Error('MTLEG client audience lookup failed: ' + error.message);
    for (const row of data || []) {
      if (row.client_email) collected.push({ email: String(row.client_email), source: 'MISSION_CLIENT' });
    }
    if (!data || data.length < 1000) break;
  }

  const { data: brokers, error: brokerError } = await admin.from('brokers')
    .select('email')
    .eq('platform_access_status', 'ACTIVE');
  if (brokerError) throw new Error('MTLEG broker audience lookup failed: ' + brokerError.message);
  for (const row of brokers || []) {
    if (row.email) collected.push({ email: String(row.email), source: 'BROKER' });
  }

  const { data: members, error: memberError } = await admin.from('broker_team_members')
    .select('email')
    .eq('is_active', true)
    .eq('member_status', 'ACTIVE');
  if (memberError) throw new Error('MTLEG broker-team audience lookup failed: ' + memberError.message);
  for (const row of members || []) {
    if (row.email) collected.push({ email: String(row.email), source: 'BROKER_TEAM' });
  }

  const seen = new Set<string>();
  const recipients: string[] = [];
  const sourceCounts: Record<string, number> = { MISSION_CLIENT: 0, BROKER: 0, BROKER_TEAM: 0 };
  for (const item of collected) {
    const email = item.email.trim();
    const key = email.toLowerCase();
    if (!EMAIL_PATTERN.test(email) || seen.has(key)) continue;
    seen.add(key);
    recipients.push(email);
    sourceCounts[item.source] += 1;
  }
  return { recipients, sourceCounts };
}

iccEmptyLegsRouter.post(
  '/:inventoryId/publish',
  async (req: AuthenticatedRequest, res: Response) => {
    const admin = getSupabaseAdmin();
    const staff = req.iccGovernance;
    const inventoryId = String(req.params.inventoryId || '').trim();
    const publicBaseUrl = String(process.env.MTLEG_PUBLIC_URL || '').trim().replace(/\/+$/, '');

    if (!admin || !staff) {
      sendError(res, 503, 'MTLEG_DISTRIBUTION_UNAVAILABLE', 'Empty-leg publication services are unavailable.', req.requestId);
      return;
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(inventoryId)) {
      sendError(res, 400, 'MTLEG_INVENTORY_ID_INVALID', 'A valid empty-leg inventory ID is required.', req.requestId);
      return;
    }
    if (!publicBaseUrl) {
      sendError(res, 503, 'MTLEG_PUBLIC_URL_NOT_CONFIGURED', 'The public client opportunity URL has not been configured. No publication transition was made.', req.requestId);
      return;
    }

    let publicOrigin: URL;
    try {
      publicOrigin = new URL(publicBaseUrl);
      if (publicOrigin.protocol !== 'https:') throw new Error('HTTPS required');
    } catch {
      sendError(res, 503, 'MTLEG_PUBLIC_URL_INVALID', 'The public client opportunity URL must be a valid HTTPS URL.', req.requestId);
      return;
    }

    try {
      const { data: inventory, error: inventoryError } = await admin.from('empty_leg_inventory')
        .select('id,public_reference,organisation_id,operator_id,aircraft_type,aircraft_registration,departure_icao,arrival_icao,departure_window_start,departure_window_end,available_seats,customer_amount,currency_code,public_description,expires_at,status,operator_confirmed_at,region_id')
        .eq('id', inventoryId)
        .maybeSingle();
      if (inventoryError) throw inventoryError;
      if (!inventory) {
        sendError(res, 404, 'MTLEG_INVENTORY_NOT_FOUND', 'The empty-leg opportunity was not found.', req.requestId);
        return;
      }
      if (!inventory.operator_confirmed_at) {
        sendError(res, 409, 'MTLEG_OPERATOR_CONFIRMATION_REQUIRED', 'An operator-confirmed opportunity is required before publication.', req.requestId);
        return;
      }
      if (new Date(inventory.expires_at).getTime() <= Date.now()) {
        sendError(res, 409, 'MTLEG_OPPORTUNITY_EXPIRED', 'The opportunity has expired and cannot be published.', req.requestId);
        return;
      }
      if (!['APPROVED', 'PUBLISHED'].includes(String(inventory.status))) {
        sendError(res, 409, 'MTLEG_APPROVAL_REQUIRED', 'The opportunity must pass ICC validation and commercial approval before publication.', req.requestId, {
          current_status: inventory.status,
          required_status: 'APPROVED',
        });
        return;
      }

      const { data: permitted, error: permissionError } = await admin.rpc('icc_user_has_permission', {
        p_user_id: staff.authUserId,
        p_permission_code: 'empty_leg.manage',
        p_region_id: inventory.region_id,
      });
      if (permissionError || permitted !== true) {
        sendError(res, 403, 'MTLEG_REGION_PERMISSION_REQUIRED', 'Your ICC identity does not have empty-leg publication authority for this region.', req.requestId, {
          region_id: inventory.region_id,
        });
        return;
      }

      const { recipients, sourceCounts } = await collectRecipients(admin);
      if (recipients.length === 0) {
        sendError(res, 409, 'MTLEG_DISTRIBUTION_AUDIENCE_EMPTY', 'No valid client or broker email recipients were found.', req.requestId);
        return;
      }

      // The database transition is the authoritative publication gate.
      if (inventory.status === 'APPROVED') {
        const { error: transitionError } = await admin.rpc('icc_transition_empty_leg', {
          p_inventory_id: inventoryId,
          p_to_status: 'PUBLISHED',
          p_actor_user_id: staff.authUserId,
          p_reason: 'ICC approved publication of operator-confirmed MTLEG opportunity.',
          p_idempotency_key: 'mtleg-publish:' + inventoryId,
          p_payload: { source: 'ICC_EMPTY_LEG_PUBLICATION_API', icc_code: staff.iccCode, authority_code: staff.authorityCode },
        });
        if (transitionError) {
          sendError(res, 409, 'MTLEG_PUBLICATION_TRANSITION_REJECTED', 'The database rejected the empty-leg publication transition.', req.requestId, {
            reason: transitionError.message,
          });
          return;
        }
      }

      const publicUrl = new URL('/empty-legs/' + encodeURIComponent(String(inventory.public_reference)), publicOrigin).toString();
      const batches = chunkRecipients(recipients);
      let deliveredBatches = 0;
      let skippedBatches = 0;
      const failures: Array<{ batch: number; reason: string }> = [];

      for (let index = 0; index < batches.length; index += 1) {
        const batchNumber = index + 1;
        const idempotencyKey = 'mtleg:' + inventoryId + ':distribution:' + batchNumber;
        const { data: priorEvent, error: priorEventError } = await admin.from('empty_leg_events')
          .select('id')
          .eq('inventory_id', inventoryId)
          .eq('idempotency_key', idempotencyKey)
          .maybeSingle();
        if (priorEventError) throw priorEventError;
        if (priorEvent) {
          skippedBatches += 1;
          continue;
        }

        const result = await sendEmptyLegDistributionEmail({
          recipients: batches[index],
          publicUrl,
          departureIcao: inventory.departure_icao,
          arrivalIcao: inventory.arrival_icao,
          departureWindowStart: inventory.departure_window_start,
          departureWindowEnd: inventory.departure_window_end,
          aircraftType: inventory.aircraft_type,
          aircraftRegistration: inventory.aircraft_registration,
          availableSeats: inventory.available_seats,
          customerAmount: inventory.customer_amount,
          currencyCode: inventory.currency_code,
          publicDescription: inventory.public_description,
          inventoryReference: String(inventory.public_reference),
          batchNumber,
        });
        if (!result.dispatched) {
          failures.push({ batch: batchNumber, reason: result.reason || 'GAS mail relay did not accept the message' });
          continue;
        }

        const { error: eventError } = await admin.from('empty_leg_events').insert({
          inventory_id: inventoryId,
          event_type: 'DISTRIBUTION_EMAIL_SENT',
          previous_status: null,
          new_status: 'PUBLISHED',
          actor_type: 'SYSTEM',
          actor_id: DISTRIBUTION_ACTOR,
          reason: 'Branded MTLEG opportunity notification accepted by GAS mail relay.',
          idempotency_key: idempotencyKey,
          payload: {
            batch_number: batchNumber,
            recipient_count: batches[index].length,
            audience_source_counts: sourceCounts,
            template: 'MTLEG_CONFIRMED_OPPORTUNITY',
            public_reference: inventory.public_reference,
          },
        });
        if (eventError) throw new Error('Email accepted but distribution audit event could not be recorded: ' + eventError.message);
        deliveredBatches += 1;
      }

      if (failures.length > 0) {
        sendError(res, 502, 'MTLEG_DISTRIBUTION_PARTIAL', 'The opportunity is published, but one or more email batches were not accepted. Retry this endpoint to resume failed batches.', req.requestId, {
          delivered_batches: deliveredBatches,
          skipped_batches: skippedBatches,
          failed_batches: failures,
          total_batches: batches.length,
          recipient_count: recipients.length,
        });
        return;
      }

      sendSuccess(res, 200, {
        inventory_id: inventoryId,
        public_reference: inventory.public_reference,
        status: 'PUBLISHED',
        public_url: publicUrl,
        recipient_count: recipients.length,
        audience_source_counts: sourceCounts,
        delivered_batches: deliveredBatches,
        skipped_batches: skippedBatches,
      }, req.requestId);
    } catch (error) {
      console.error('[15D ICC] Empty-leg publication and distribution failed.', {
        inventoryId,
        actorId: staff.authUserId,
        message: error instanceof Error ? error.message : String(error),
      });
      sendError(res, 500, 'MTLEG_PUBLICATION_FAILED', 'Empty-leg publication and branded distribution could not be completed.', req.requestId);
    }
  },
);
