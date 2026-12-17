import { dispatchGasEmail, type MailDispatchResult } from './mailer.ts';

const INTERNAL_DELIVERY_ADDRESS = '15dgroup.ng@gmail.com';
const BATCH_SIZE = 350;

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function formatUtc(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return new Intl.DateTimeFormat('en-GB', {
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit',
    minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short',
  }).format(date);
}

export function chunkRecipients(recipients: string[]): string[][] {
  const batches: string[][] = [];
  for (let index = 0; index < recipients.length; index += BATCH_SIZE) {
    batches.push(recipients.slice(index, index + BATCH_SIZE));
  }
  return batches;
}

export async function sendEmptyLegDistributionEmail(params: {
  recipients: string[];
  publicUrl: string;
  departureIcao: string;
  arrivalIcao: string;
  departureWindowStart: string;
  departureWindowEnd: string;
  aircraftType: string;
  aircraftRegistration?: string | null;
  availableSeats: number;
  customerAmount: string | number;
  currencyCode: string;
  publicDescription?: string | null;
  inventoryReference: string;
  batchNumber: number;
}): Promise<MailDispatchResult> {
  let safeUrl: URL;
  try {
    safeUrl = new URL(params.publicUrl);
    if (safeUrl.protocol !== 'https:') throw new Error('HTTPS required');
  } catch {
    return { dispatched: false, reason: 'MTLEG public URL must be a valid HTTPS URL' };
  }

  const route = params.departureIcao + ' → ' + params.arrivalIcao;
  const dateWindow = formatUtc(params.departureWindowStart) + ' – ' + formatUtc(params.departureWindowEnd);
  const aircraft = params.aircraftRegistration
    ? params.aircraftType + ' · ' + params.aircraftRegistration
    : params.aircraftType;
  const price = params.currencyCode + ' ' + Number(params.customerAmount).toLocaleString('en-US');
  const description = params.publicDescription
    ? '<p style="margin:16px 0;color:#D5D9E2;">' + escapeHtml(params.publicDescription) + '</p>'
    : '';

  const html = '<div style="margin:0;background:#080A0F;padding:32px 16px;color:#F6F7F9;font-family:Arial,Helvetica,sans-serif;">' +
    '<div style="max-width:620px;margin:0 auto;border:1px solid #252A34;background:#11151D;">' +
    '<div style="padding:24px 28px;border-bottom:1px solid #252A34;">' +
    '<div style="font-size:11px;letter-spacing:3px;color:#8CB8FF;font-weight:700;">15D WINGS™</div>' +
    '<div style="font-size:10px;letter-spacing:2px;color:#A7AFBD;margin-top:7px;">EMPTY LEG INTELLIGENCE</div></div>' +
    '<div style="padding:30px 28px;">' +
    '<div style="font-size:10px;letter-spacing:2px;color:#B9A06A;font-weight:700;">OPERATOR-CONFIRMED OPPORTUNITY</div>' +
    '<h1 style="font-size:27px;line-height:1.2;font-weight:600;margin:12px 0 22px;color:#FFFFFF;">A confirmed empty-leg opportunity is available.</h1>' +
    '<div style="padding:18px 20px;background:#090C12;border:1px solid #293241;">' +
    '<div style="font-size:23px;font-weight:700;color:#FFFFFF;">' + escapeHtml(route) + '</div>' +
    '<div style="font-size:13px;color:#B7C0CE;margin-top:12px;">Departure window (UTC)</div>' +
    '<div style="font-size:14px;color:#FFFFFF;margin-top:4px;">' + escapeHtml(dateWindow) + '</div>' +
    '<div style="font-size:13px;color:#B7C0CE;margin-top:12px;">Aircraft</div>' +
    '<div style="font-size:14px;color:#FFFFFF;margin-top:4px;">' + escapeHtml(aircraft) + '</div>' +
    '<div style="font-size:13px;color:#B7C0CE;margin-top:12px;">Available seats</div>' +
    '<div style="font-size:14px;color:#FFFFFF;margin-top:4px;">' + escapeHtml(params.availableSeats) + '</div>' +
    '<div style="font-size:13px;color:#B7C0CE;margin-top:12px;">Published customer price</div>' +
    '<div style="font-size:18px;color:#FFFFFF;font-weight:700;margin-top:4px;">' + escapeHtml(price) + '</div></div>' +
    description +
    '<p style="font-size:13px;line-height:1.7;color:#C5CBD5;margin:22px 0 0;">15D Wings™ publishes only empty-leg opportunities that have been operator-confirmed and passed the required 15D validation and approval checks at the time of publication.</p>' +
    '<div style="margin-top:16px;padding:15px 16px;border-left:2px solid #B9A06A;background:#0B0E14;color:#AEB7C5;font-size:12px;line-height:1.7;"><strong style="color:#E5E8EE;">Important operational notice:</strong> An empty leg is linked to an underlying repositioning movement. Although this opportunity is confirmed for publication, subsequent technical, weather, regulatory or operational events may still affect execution. This notification is not a booking confirmation or a commitment of aircraft to a particular customer. A request must be accepted and a formal offer issued before a mission is formed.</div>' +
    '<div style="margin-top:26px;"><a href="' + escapeHtml(safeUrl.toString()) + '" style="display:inline-block;background:#1877F2;color:#FFFFFF;text-decoration:none;font-size:13px;font-weight:700;padding:14px 22px;">VIEW OPPORTUNITY</a></div></div>' +
    '<div style="padding:18px 28px;border-top:1px solid #252A34;color:#7F8998;font-size:11px;line-height:1.6;">15D Wings™ · Architects of Certainty<br/>This is an automated opportunity notification. Do not reply with booking or payment instructions.</div></div></div>';

  const textBody = [
    '15D WINGS™ — EMPTY LEG INTELLIGENCE',
    'OPERATOR-CONFIRMED OPPORTUNITY',
    route,
    'Departure window (UTC): ' + dateWindow,
    'Aircraft: ' + aircraft,
    'Available seats: ' + params.availableSeats,
    'Published customer price: ' + price,
    params.publicDescription || '',
    '15D Wings publishes only operator-confirmed empty-leg opportunities that have passed the required validation and approval checks at publication.',
    'Important: Empty legs depend on an underlying repositioning movement. Subsequent technical, weather, regulatory or operational events may still affect execution. This notification is not a booking confirmation or an aircraft commitment. A request must be accepted and a formal offer issued before a mission is formed.',
    'View opportunity: ' + safeUrl.toString(),
  ].filter(Boolean).join('\n\n');

  return dispatchGasEmail({
    to: INTERNAL_DELIVERY_ADDRESS,
    bcc: params.recipients,
    subject: '15D Wings™ | Confirmed Empty Leg: ' + route,
    text: textBody,
    html,
    template: 'MTLEG_CONFIRMED_OPPORTUNITY',
    metadata: {
      request_id: 'mtleg_' + params.inventoryReference + '_batch_' + params.batchNumber + '_' + crypto.randomUUID(),
    },
  });
}
