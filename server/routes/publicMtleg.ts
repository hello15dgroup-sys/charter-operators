import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { getSupabaseAdmin } from '../services/supabase.ts';
import { enqueueMtlegNotification, dispatchMtlegNotificationOutbox } from '../services/mtlegOutbox.ts';

export const publicMtlegRouter = Router();

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function esc(value: unknown): string {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function money(currency: string, amount: unknown): string {
  const value = Number(amount);
  return currency + ' ' + (Number.isFinite(value) ? value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—');
}

function dateWindow(start: string, end: string): string {
  const fmt = (value: string) => new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC',
  }).format(new Date(value)) + ' UTC';
  return fmt(start) + ' – ' + fmt(end);
}

function pageShell(title: string, description: string, body: string, canonical?: string, jsonLd?: unknown, noIndex = false): string {
  const canonicalTag = canonical ? '<link rel="canonical" href="' + esc(canonical) + '">' : '';
  const robots = noIndex ? '<meta name="robots" content="noindex,nofollow">' : '<meta name="robots" content="index,follow,max-image-preview:large">';
  const ld = jsonLd ? '<script type="application/ld+json">' + JSON.stringify(jsonLd).replace(/</g, '\\u003c') + '</script>' : '';
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + esc(title) + '</title><meta name="description" content="' + esc(description) + '">' + robots + canonicalTag +
    '<meta property="og:type" content="website"><meta property="og:title" content="' + esc(title) + '">' +
    '<meta property="og:description" content="' + esc(description) + '">' + ld +
    '<style>@import url(https://fonts.googleapis.com/css2?family=Lexend:wght@300;400;500;600;700&family=Syncopate:wght@400;700&display=swap);:root{color-scheme:light}*{box-sizing:border-box}body{margin:0;background:#f7f9fc;color:#101b31;font:16px/1.65 Lexend,Arial,sans-serif}.wrap{width:min(100% - 32px,1080px);margin:0 auto}.top{padding:23px 0;background:#fff;border-bottom:1px solid #e5eaf2}.brand{font-size:12px;letter-spacing:.24em;font-weight:700;color:#101b31}.brand span{display:block;margin-top:4px;font-size:9px;color:#63718a;letter-spacing:.2em}.hero{padding:54px 0 30px}.eyebrow{font-family:Syncopate,Arial,sans-serif;font-size:9px;letter-spacing:.16em;color:#a88748;text-transform:uppercase}.hero h1{font-family:Syncopate,Arial,sans-serif;font-size:clamp(25px,4.4vw,42px);font-weight:400;text-transform:uppercase;letter-spacing:.015em;line-height:1.25;max-width:820px;margin:14px 0;color:#101b31}.muted{color:#59677f}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px}.card{display:block;border:1px solid #e1e7f0;background:#fff;border-radius:16px;padding:20px;color:inherit;text-decoration:none;box-shadow:0 8px 26px rgba(16,27,49,.045);transition:transform .18s,border-color .18s}.card:hover{transform:translateY(-2px);border-color:#1877f2}.route{font-size:22px;font-weight:700;color:#101b31}.meta{font-size:12px;color:#65738b;margin-top:8px}.price{font-size:18px;font-weight:700;margin-top:18px;color:#101b31}.btn{display:inline-block;background:#1877f2;color:white;text-decoration:none;border:0;border-radius:9px;padding:13px 18px;font-weight:700;font-size:12px;cursor:pointer}.panel{border:1px solid #e1e7f0;background:#fff;border-radius:16px;padding:22px;margin:20px 0;box-shadow:0 8px 26px rgba(16,27,49,.04)}.row{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px}.field label{display:block;font-size:10px;letter-spacing:.1em;text-transform:uppercase;color:#65738b;margin-bottom:6px}.field input,.field textarea,.field select{width:100%;border:1px solid #d8e0eb;border-radius:8px;background:#fff;color:#101b31;padding:12px;font:inherit}.notice{border-left:3px solid #c5a059;background:#f4f7fb;color:#53627a;padding:14px;font-size:12px;margin-top:20px}.footer{border-top:1px solid #e1e7f0;padding:22px 0;margin-top:45px;color:#718096;font-size:11px}.empty{border:1px dashed #c8d2e0;border-radius:14px;padding:24px;color:#65738b;background:#fff}@media(max-width:560px){.hero{padding-top:36px}.panel{padding:17px}.route{font-size:20px}} </style></head><body><header class="top"><div class="wrap"><div class="brand">15D WINGS™<span>EMPTY LEG INTELLIGENCE</span></div></div></header><main class="wrap">' + body +
    '</main><footer class="footer"><div class="wrap">15D Wings™ · Architects of Certainty · Operator-declared opportunities are published after automated platform checks. Publication does not guarantee continued availability or flight execution; the operator reconfirms before any firm offer.</div></footer></body></html>';
}

function publicBase(req: Request): URL | null {
  const configured = String(process.env.MTLEG_PUBLIC_URL || '').trim();
  try {
    const url = new URL(configured || req.protocol + '://' + req.get('host'));
    return url.protocol === 'https:' ? url : null;
  } catch { return null; }
}

function notFound(res: Response): void {
  res.status(404).type('html').send(pageShell('Opportunity unavailable | 15D Wings™',
    'This empty-leg opportunity is no longer publicly available.',
    '<section class="hero"><div class="eyebrow">OPPORTUNITY UNAVAILABLE</div><h1>This opportunity is no longer available.</h1><p class="muted">It may have expired, been withdrawn or already been taken. Return to the current opportunities list.</p><a class="btn" href="/empty-legs">VIEW CURRENT OPPORTUNITIES</a></section>',
    undefined, undefined, true));
}

async function queueInterestNotifications(admin: NonNullable<ReturnType<typeof getSupabaseAdmin>>, inventory: any, interest: any): Promise<void> {
  const [{ data: org }, { data: operator }] = await Promise.all([
    admin.from('organisations').select('business_email,legal_name').eq('id', inventory.organisation_id).maybeSingle(),
    admin.from('operators').select('auth_user_id,user_id,contact_email').eq('id', inventory.operator_id).maybeSingle(),
  ]);
  const operatorEmail = String(operator?.contact_email || org?.business_email || '').trim();
  const operatorUserId = String(operator?.auth_user_id || operator?.user_id || '');
  const summary = (interest.requester_name || 'A prospective customer') + ' (' + interest.requester_email +
    ') requested ' + interest.requested_seats + ' seat(s) on ' + inventory.departure_icao + ' to ' + inventory.arrival_icao +
    '. Review the interest and reconfirm availability before issuing a formal offer.';

  await enqueueMtlegNotification(admin, {
    eventType: 'MTLEG_INTEREST_RECEIVED', recipientType: 'OPERATOR',
    recipientUserId: operatorUserId || null, recipientEmail: operatorEmail || null,
    recipientOrganisationId: String(inventory.organisation_id),
    title: 'New customer interest received', message: summary,
    actionPath: '/empty-legs', resourceType: 'MTLEG_INTEREST', resourceId: String(interest.id),
    dedupeKey: 'mtleg-interest-received:' + interest.id + ':operator',
    email: operatorEmail ? {
      subject: '15D Wings™ | New MTLEG customer interest',
      heading: 'A customer has expressed interest in your empty-leg opportunity.',
      summary, reference: String(inventory.public_reference),
      actionUrl: String(process.env.APP_URL || '').trim() || null,
      actionLabel: 'OPEN OPERATOR WORKSPACE',
    } : null,
  });

  const { data: staff } = await admin.from('icc_staff')
    .select('auth_user_id,base_region_id')
    .eq('account_status', 'ACTIVE').eq('employment_status', 'ACTIVE');
  for (const member of staff || []) {
    if (!member.auth_user_id) continue;
    const { data: allowed } = await admin.rpc('icc_user_has_permission', {
      p_user_id: member.auth_user_id, p_permission_code: 'empty_leg.manage', p_region_id: inventory.region_id,
    });
    if (allowed !== true) continue;
    const { data: user } = await admin.auth.admin.getUserById(String(member.auth_user_id));
    const email = String(user?.user?.email || '').trim();
    await enqueueMtlegNotification(admin, {
      eventType: 'MTLEG_INTEREST_RECEIVED', recipientType: 'ICC',
      recipientUserId: String(member.auth_user_id), recipientEmail: email || null,
      title: 'MTLEG customer interest received',
      message: 'A customer has expressed interest in ' + inventory.departure_icao + ' to ' + inventory.arrival_icao + '. The operator has been notified.',
      actionPath: '/v1/icc/empty-legs/' + inventory.id,
      resourceType: 'MTLEG_INTEREST', resourceId: String(interest.id),
      dedupeKey: 'mtleg-interest-received:' + interest.id + ':icc:' + member.auth_user_id,
      email: email ? {
        subject: '15D Wings™ | MTLEG interest received',
        heading: 'A customer has expressed interest in a published opportunity.',
        summary: 'Interest ' + interest.id + ' was received for ' + inventory.departure_icao + ' to ' + inventory.arrival_icao + '. The operator has been notified; no mission or payment has been activated.',
        reference: String(inventory.public_reference),
        actionUrl: String(process.env.MTLEG_ICC_WORKSPACE_URL || '').trim() || null,
        actionLabel: 'OPEN ICC MTLEG WORKSPACE',
      } : null,
    });
  }
}

publicMtlegRouter.get('/api/public/empty-legs', async (_req, res) => {
  const admin = getSupabaseAdmin();
  if (!admin) return res.status(503).json({ error: 'Empty-leg inventory is temporarily unavailable.' });
  const { data, error } = await admin.from('empty_leg_inventory')
    .select('public_reference,departure_icao,arrival_icao,departure_window_start,departure_window_end,aircraft_type,available_seats,customer_amount,currency_code,expires_at,public_description,status')
    .in('status', ['PUBLISHED', 'INTEREST_RECEIVED'])
    .gt('expires_at', new Date().toISOString())
    .order('departure_window_start', { ascending: true }).limit(100);
  if (error) return res.status(503).json({ error: 'Published opportunities could not be loaded.' });
  const base = publicBase(_req);
  const items = (data || []).map(item => ({
    public_reference: item.public_reference,
    departure_icao: item.departure_icao,
    arrival_icao: item.arrival_icao,
    departure_window_start: item.departure_window_start,
    departure_window_end: item.departure_window_end,
    aircraft_type: item.aircraft_type,
    available_seats: item.available_seats,
    customer_amount: item.customer_amount,
    currency_code: item.currency_code,
    expires_at: item.expires_at,
    public_description: item.public_description,
    status: item.status,
    public_url: base ? new URL('/empty-legs/' + encodeURIComponent(String(item.public_reference)), base).toString() : null,
  }));
  res.set({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Max-Age': '300',
    'Cache-Control': 'public, max-age=45, s-maxage=60',
    'Vary': 'Origin',
  }).status(200).json({ items, updated_at: new Date().toISOString() });
});

publicMtlegRouter.options('/api/public/empty-legs', (_req, res) => {
  res.set({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Max-Age': '300',
  }).status(204).end();
});

publicMtlegRouter.get('/robots.txt', (req, res) => {
  const base = publicBase(req);
  const sitemap = base ? new URL('/sitemap.xml', base).toString() : '/sitemap.xml';
  res.type('text/plain').send('User-agent: *\nAllow: /empty-legs\nDisallow: /mtleg/offer/\nDisallow: /v1/\nSitemap: ' + sitemap + '\n');
});

publicMtlegRouter.get('/sitemap.xml', async (_req, res) => {
  const admin = getSupabaseAdmin();
  const base = publicBase(_req);
  if (!admin || !base) return res.status(503).type('text/plain').send('Sitemap temporarily unavailable.');
  const { data, error } = await admin.from('empty_leg_inventory')
    .select('public_reference,updated_at,departure_window_start')
    .in('status', ['PUBLISHED', 'INTEREST_RECEIVED'])
    .gt('expires_at', new Date().toISOString())
    .order('departure_window_start', { ascending: true }).limit(5000);
  if (error) return res.status(503).type('text/plain').send('Sitemap temporarily unavailable.');
  const urls = (data || []).map(item => '<url><loc>' + esc(new URL('/empty-legs/' + encodeURIComponent(String(item.public_reference)), base).toString()) +
    '</loc><lastmod>' + esc(new Date(item.updated_at || item.departure_window_start).toISOString()) + '</lastmod></url>').join('');
  res.type('application/xml').send('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    '<url><loc>' + esc(new URL('/empty-legs', base).toString()) + '</loc></url>' + urls + '</urlset>');
});

publicMtlegRouter.get('/empty-legs', async (req, res) => {
  const admin = getSupabaseAdmin();
  const base = publicBase(req);
  if (!admin) return res.status(503).type('html').send(pageShell('Empty Leg Intelligence | 15D Wings™',
    'Current operator-confirmed empty-leg opportunities.', '<section class="hero"><h1>Empty Leg Intelligence</h1><p>Opportunities are temporarily unavailable. Please return shortly.</p></section>', undefined, undefined, true));
  const { data, error } = await admin.from('empty_leg_inventory')
    .select('public_reference,departure_icao,arrival_icao,departure_window_start,departure_window_end,aircraft_type,available_seats,customer_amount,currency_code,expires_at,public_description')
    .in('status', ['PUBLISHED', 'INTEREST_RECEIVED'])
    .gt('expires_at', new Date().toISOString())
    .order('departure_window_start', { ascending: true }).limit(100);
  if (error) return res.status(503).type('html').send('Opportunity listings are temporarily unavailable.');
  const cards = (data || []).map(item => '<a class="card" href="/empty-legs/' + encodeURIComponent(String(item.public_reference)) + '">' +
    '<div class="eyebrow">OPERATOR-CONFIRMED OPPORTUNITY</div><div class="route">' + esc(item.departure_icao) + ' → ' + esc(item.arrival_icao) + '</div>' +
    '<div class="meta">' + esc(dateWindow(item.departure_window_start, item.departure_window_end)) + '</div>' +
    '<div class="meta">' + esc(item.aircraft_type) + ' · ' + esc(item.available_seats) + ' seats available</div>' +
    '<div class="price">' + esc(money(item.currency_code, item.customer_amount)) + '</div>' +
    (item.public_description ? '<p class="meta">' + esc(item.public_description) + '</p>' : '') +
    '<div class="meta">View opportunity →</div></a>').join('');
  const canonical = base ? new URL('/empty-legs', base).toString() : undefined;
  const body = '<section class="hero"><div class="eyebrow">15D WINGS™ · EMPTY LEG INTELLIGENCE</div><h1>Confirmed opportunities. Clear terms. Disciplined execution.</h1><p class="muted">Explore operator-confirmed repositioning opportunities that have passed 15D verification and commercial approval. Expressing interest is not a booking or a mission activation.</p></section>' +
    ((data || []).length ? '<section class="grid">' + cards + '</section>' : '<div class="empty">There are no currently published opportunities. Check back later.</div>') +
    '<div class="notice"><strong>Operational notice:</strong> An opportunity is confirmed for publication at the time it is released. Subsequent technical, weather, regulatory or operational events may still affect execution. A customer-specific formal offer and verified payment are required before a mission is activated.</div>';
  res.type('html').send(pageShell('Confirmed Empty Leg Opportunities | 15D Wings™',
    'Explore currently published, operator-confirmed empty-leg opportunities from 15D Wings™.', body, canonical));
});

publicMtlegRouter.get('/empty-legs/:publicReference', async (req, res) => {
  const admin = getSupabaseAdmin();
  if (!admin) return res.status(503).type('html').send('Opportunity service temporarily unavailable.');
  const { data: item, error } = await admin.from('empty_leg_inventory')
    .select('public_reference,departure_icao,arrival_icao,departure_window_start,departure_window_end,aircraft_type,available_seats,customer_amount,currency_code,expires_at,public_description,status')
    .eq('public_reference', req.params.publicReference).maybeSingle();
  if (error || !item || !['PUBLISHED', 'INTEREST_RECEIVED'].includes(String(item.status)) ||
      new Date(item.expires_at).getTime() <= Date.now()) return notFound(res);
  const base = publicBase(req);
  const canonical = base ? new URL('/empty-legs/' + encodeURIComponent(String(item.public_reference)), base).toString() : undefined;
  const title = item.departure_icao + ' to ' + item.arrival_icao + ' Empty Leg | 15D Wings™';
  const description = 'Operator-confirmed empty-leg opportunity from ' + item.departure_icao + ' to ' + item.arrival_icao +
    '. ' + item.available_seats + ' seats. ' + money(item.currency_code, item.customer_amount) + '.';
  const jsonLd = {
    '@context': 'https://schema.org', '@type': 'Offer', name: title,
    description, price: Number(item.customer_amount), priceCurrency: item.currency_code,
    availability: 'https://schema.org/InStock', validThrough: item.expires_at,
    url: canonical, itemOffered: { '@type': 'Service', name: 'Private charter empty-leg opportunity',
      description: 'A customer-specific charter opportunity based on an operator-confirmed repositioning movement.' },
  };
  const form = '<section class="panel"><h2>Express interest</h2><p class="muted">This is a request for operator reconfirmation, not a booking. The operator will review your requirements before issuing any formal offer.</p>' +
    '<form method="post" action="/empty-legs/' + encodeURIComponent(String(item.public_reference)) + '/interest">' +
    '<input type="hidden" name="idempotency_key" value="' + esc(crypto.randomUUID()) + '">' +
    '<div style="position:absolute;left:-10000px" aria-hidden="true"><label>Leave this field blank<input name="website" tabindex="-1" autocomplete="off"></label></div>' +
    '<div class="row"><div class="field"><label>Your name</label><input name="requester_name" maxlength="160" required autocomplete="name"></div>' +
    '<div class="field"><label>Email address</label><input type="email" name="requester_email" maxlength="254" required autocomplete="email"></div>' +
    '<div class="field"><label>Passengers</label><input type="number" name="requested_seats" min="1" max="' + esc(item.available_seats) + '" value="1" required></div>' +
    '<div class="field"><label>Date flexibility</label><select name="flexibility"><option value="NONE">No flexibility</option><option value="PLUS_MINUS_3_HOURS">± 3 hours</option><option value="PLUS_MINUS_6_HOURS">± 6 hours</option><option value="PLUS_MINUS_1_DAY">± 1 day</option></select></div></div>' +
    '<div class="field" style="margin-top:14px"><label>Additional requirements (optional)</label><textarea name="requirements" rows="3" maxlength="1200" placeholder="Baggage, passenger requirements or other relevant details"></textarea></div>' +
    '<p class="meta">Your details are used to process this enquiry and will be shared with the operator and relevant 15D personnel to respond.</p>' +
    '<button class="btn" type="submit">SUBMIT INTEREST</button></form></section>';
  const body = '<section class="hero"><div class="eyebrow">OPERATOR-CONFIRMED OPPORTUNITY</div><h1>' + esc(item.departure_icao) + ' → ' + esc(item.arrival_icao) + '</h1>' +
    '<p class="muted">' + esc(dateWindow(item.departure_window_start, item.departure_window_end)) + '</p><div class="price">' + esc(money(item.currency_code, item.customer_amount)) + '</div></section>' +
    '<section class="panel"><div class="row"><div><div class="eyebrow">AIRCRAFT</div><div>' + esc(item.aircraft_type) + '</div></div>' +
    '<div><div class="eyebrow">AVAILABLE SEATS</div><div>' + esc(item.available_seats) + '</div></div>' +
    '<div><div class="eyebrow">REQUEST WINDOW CLOSES</div><div>' + esc(new Date(item.expires_at).toLocaleString('en-GB', { timeZone: 'UTC' })) + ' UTC</div></div></div>' +
    (item.public_description ? '<p class="muted" style="margin-top:18px">' + esc(item.public_description) + '</p>' : '') + '</section>' + form +
    '<div class="notice"><strong>Operational notice:</strong> This opportunity was confirmed and approved for publication at the time of release. Subsequent technical, weather, regulatory or operational events may still affect execution. It is not a confirmed booking. A formal offer, customer acceptance and verified payment are required before mission activation.</div>';
  res.type('html').send(pageShell(title, description, body, canonical, jsonLd));
});

publicMtlegRouter.post('/empty-legs/:publicReference/interest', async (req: Request, res: Response) => {
  const admin = getSupabaseAdmin();
  if (!admin) return res.status(503).type('html').send('Interest intake is temporarily unavailable.');
  const body = req.body || {};
  if (String(body.website || '').trim()) return res.status(202).type('html').send(pageShell('Interest received | 15D Wings™',
    'Your enquiry has been received.', '<section class="hero"><h1>Thank you.</h1><p class="muted">Your enquiry has been received.</p></section>', undefined, undefined, true));
  const name = String(body.requester_name || '').trim().slice(0, 160);
  const email = String(body.requester_email || '').trim().toLowerCase();
  const seats = Number(body.requested_seats);
  const idempotencyKey = String(body.idempotency_key || req.get('Idempotency-Key') || '').trim();
  const flexibility = String(body.flexibility || 'NONE').trim();
  const requirements = String(body.requirements || '').trim().slice(0, 1200);
  if (!name || !EMAIL_PATTERN.test(email) || !Number.isInteger(seats) || seats < 1 ||
      !/^[A-Za-z0-9:_-]{12,160}$/.test(idempotencyKey) ||
      !['NONE', 'PLUS_MINUS_3_HOURS', 'PLUS_MINUS_6_HOURS', 'PLUS_MINUS_1_DAY'].includes(flexibility)) {
    return res.status(400).type('html').send(pageShell('Check your enquiry | 15D Wings™',
      'Some enquiry details need correction.', '<section class="hero"><h1>Please check your details.</h1><p class="muted">The name, email, passenger count or request reference is invalid. Return to the opportunity and try again.</p><a class="btn" href="/empty-legs/' + esc(req.params.publicReference) + '">RETURN TO OPPORTUNITY</a></section>', undefined, undefined, true));
  }
  const { data, error } = await admin.rpc('mtleg_record_interest', {
    p_public_reference: String(req.params.publicReference),
    p_requester_type: 'CLIENT',
    p_requester_name: name,
    p_requester_email: email,
    p_requested_seats: seats,
    p_request_details: { flexibility, requirements },
    p_idempotency_key: idempotencyKey,
  });
  if (error || !data?.interest_id) {
    return res.status(409).type('html').send(pageShell('Enquiry not accepted | 15D Wings™',
      'The opportunity may no longer be available.', '<section class="hero"><h1>We could not accept this enquiry.</h1><p class="muted">The opportunity may have expired, become unavailable or have insufficient capacity. Please check the current listings.</p><a class="btn" href="/empty-legs">VIEW CURRENT OPPORTUNITIES</a></section>', undefined, undefined, true));
  }
  const [{ data: inventory }, { data: interest }] = await Promise.all([
    admin.from('empty_leg_inventory').select('id,public_reference,organisation_id,operator_id,departure_icao,arrival_icao,region_id').eq('id', data.inventory_id).maybeSingle(),
    admin.from('empty_leg_interests').select('id,requester_name,requester_email,requested_seats').eq('id', data.interest_id).maybeSingle(),
  ]);
  if (inventory && interest && !data.duplicate) {
    await queueInterestNotifications(admin, inventory, interest);
    await admin.from('empty_leg_events').insert({
      inventory_id: inventory.id, event_type: 'MTLEG_INTEREST_NOTIFICATION_QUEUED',
      actor_type: 'SYSTEM', actor_id: 'MTLEG_PUBLIC_INTAKE',
      reason: 'Operator and region-authorised ICC interest notifications were queued.',
      idempotency_key: 'mtleg-interest-notifications:' + interest.id,
      payload: { interest_id: interest.id },
    });
    try { await dispatchMtlegNotificationOutbox(admin, 30); } catch (error) {
      console.error('[15D MTLEG] Interest notifications deferred to scheduled outbox.', {
        interestId: interest.id, message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const bodyHtml = '<section class="hero"><div class="eyebrow">INTEREST RECEIVED</div><h1>Your request is with the operator.</h1><p class="muted">The operator has been notified and must reconfirm availability before a formal customer-specific offer can be issued. This is not a booking and no payment is due at this stage.</p><p class="meta">Reference: ' + esc(data.interest_id) + '</p><a class="btn" href="/empty-legs">RETURN TO OPPORTUNITIES</a></section>';
  res.status(201).type('html').send(pageShell('Interest received | 15D Wings™', 'Your MTLEG enquiry has been received.', bodyHtml, undefined, undefined, true));
});

function paymentConfig(method: string): Record<string, unknown> | null {
  const envName = method === 'BANK_TRANSFER_USD' ? 'MTLEG_PAYMENT_INSTRUCTIONS_USD'
    : method === 'BANK_TRANSFER_NGN' ? 'MTLEG_PAYMENT_INSTRUCTIONS_NGN'
    : method === 'USDT' ? 'MTLEG_PAYMENT_INSTRUCTIONS_USDT' : '';
  if (!envName) return null;
  const raw = String(process.env[envName] || '').trim();
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (method === 'USDT') {
      if (!String(value.network || '').trim() || !String(value.wallet_address || '').trim()) return null;
    } else if (!String(value.bank_name || '').trim() || !String(value.account_name || '').trim() ||
      !String(value.account_number || '').trim()) return null;
    return value;
  } catch { return null; }
}

async function validateOfferToken(admin: NonNullable<ReturnType<typeof getSupabaseAdmin>>, offerId: string, rawToken: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(offerId) ||
      rawToken.length < 30 || rawToken.length > 200) return null;
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const { data } = await admin.from('mtleg_customer_access_tokens')
    .select('id,email,expires_at')
    .eq('offer_id', offerId).eq('token_hash', tokenHash)
    .is('revoked_at', null).gt('expires_at', new Date().toISOString()).maybeSingle();
  return data ? { data, tokenHash } : null;
}

function offerHtml(offer: Record<string, unknown>, inventory: Record<string, unknown>, token: string, offerId: string): string {
  const currency = String(offer.offer_currency || '');
  const snapshot = (offer.pricing_snapshot || {}) as Record<string, unknown>;
  const instructions = (offer.payment_instructions || {}) as Record<string, unknown>;
  const missionReference = String(offer.converted_mission_id || '').trim();
  const missionReferenceNotice = missionReference
    ? '<section class="panel"><div class="eyebrow">15D MISSION REFERENCE</div><div style="font-family:monospace;font-size:18px;color:#fff;margin-top:8px">' + esc(missionReference) + '</div><p class="muted" style="margin-top:8px">Your accepted offer now has a dedicated 15D mission record. Keep this reference for your Client Mission workspace and all follow-up communication.</p></section>'
    : '';
  const tokenField = '<input type="hidden" name="token" value="' + esc(token) + '">';
  const breakdown = [
    ['Operator net', money(currency, offer.operator_net_amount)],
    ['15D platform fee', money(currency, offer.fifteen_d_fee_amount)],
    ['VAT', money(currency, offer.vat_amount)],
    ['Payment processing', money(currency, offer.payment_processing_amount)],
    ['Customer total', money(currency, offer.total_client_amount)],
  ].map(([label, amount]) => '<div class="meta" style="display:flex;justify-content:space-between;gap:14px;padding:7px 0;border-bottom:1px solid #252b36"><span>' + esc(label) + '</span><strong style="color:#fff">' + esc(amount) + '</strong></div>').join('');
  let action = '';
  if (offer.status === 'ISSUED') {
    action = '<section class="panel"><h2>Accept this formal offer</h2><p class="muted">Acceptance confirms that you have reviewed the route, schedule window, aircraft category, customer price and operational disclosure. It does not activate the mission. Payment must be received and verified separately.</p><form method="post" action="/mtleg/offer/' + esc(offerId) + '/accept">' + tokenField +
      '<input type="hidden" name="idempotency_key" value="' + esc(crypto.randomUUID()) + '">' +
      '<label style="display:flex;gap:10px;margin:18px 0;font-size:13px"><input type="checkbox" name="accept_terms" value="yes" required> I accept the formal offer and the stated terms.</label>' +
      '<button class="btn" type="submit">ACCEPT FORMAL OFFER</button></form></section>';
  } else if (offer.status === 'ACCEPTED') {
    const methods = [
      ...(currency === 'USD' && paymentConfig('BANK_TRANSFER_USD') ? [['BANK_TRANSFER_USD','USD bank transfer']] : []),
      ...(currency === 'NGN' && paymentConfig('BANK_TRANSFER_NGN') ? [['BANK_TRANSFER_NGN','NGN bank transfer']] : []),
      ...(currency === 'USD' && paymentConfig('USDT') ? [['USDT','USDT transfer']] : []),
    ];
    action = '<section class="panel"><h2>Choose a payment method</h2><p class="muted">Only payment instructions configured and issued by 15D Wings™ are accepted. Do not transfer funds to account or wallet details supplied outside the official offer workflow.</p>' +
      (methods.length ? '<form method="post" action="/mtleg/offer/' + esc(offerId) + '/payment-method">' + tokenField +
        '<div class="field"><label>Payment method</label><select name="payment_method" required>' + methods.map(([value,label]) => '<option value="' + esc(value) + '">' + esc(label) + '</option>').join('') + '</select></div>' +
        '<button class="btn" style="margin-top:16px" type="submit">ISSUE PAYMENT INSTRUCTIONS</button></form>' :
        '<p class="notice">Payment instructions are not yet configured for this currency. Your offer is accepted, but do not transfer funds until official instructions appear here. Contact 15D Wings™ for assistance.</p>') +
      '</section>';
  } else if (offer.status === 'PAYMENT_PENDING' && offer.payment_status === 'PENDING') {
    const details = Object.entries(instructions).map(([key,value]) => '<div class="meta" style="display:flex;justify-content:space-between;gap:14px;padding:6px 0;border-bottom:1px solid #252b36"><span>' + esc(key.replaceAll('_',' ')) + '</span><strong style="color:#fff;text-align:right;word-break:break-word">' + esc(value) + '</strong></div>').join('');
    action = '<section class="panel"><h2>Payment instructions</h2><div class="price">' + esc(money(currency, offer.total_client_amount)) + '</div>' + details +
      '<p class="notice">Use the exact amount and reference shown. Payment is not confirmed by submitting a receipt or transaction reference. Strategic Authority must independently verify settlement.</p>' +
      '<form method="post" action="/mtleg/offer/' + esc(offerId) + '/payment-evidence"><input type="hidden" name="token" value="' + esc(token) + '">' +
      '<div class="field"><label>Bank transfer reference or blockchain transaction hash</label><input name="evidence_reference" maxlength="240" required></div>' +
      '<button class="btn" style="margin-top:16px" type="submit">SUBMIT PAYMENT EVIDENCE</button></form></section>';
  } else if (offer.payment_status === 'EVIDENCE_RECEIVED') {
    action = '<section class="panel"><h2>Payment evidence received</h2><p class="muted">Your payment reference has been received. Strategic Authority must independently verify the transaction before the mission can be activated. This screen is not a settlement confirmation.</p><div class="eyebrow" style="margin-top:15px">STATUS · AWAITING VERIFICATION</div></section>';
  } else {
    action = '<section class="panel"><h2>Offer status</h2><p class="muted">' + esc(String(offer.status).replaceAll('_',' ')) + ' · ' + esc(String(offer.payment_status).replaceAll('_',' ')) + '</p></section>';
  }
  const body = '<section class="hero"><div class="eyebrow">15D WINGS™ · CUSTOMER-SPECIFIC FORMAL OFFER</div><h1>' +
    esc(inventory.departure_icao) + ' → ' + esc(inventory.arrival_icao) + '</h1><p class="muted">' +
    esc(dateWindow(String(inventory.departure_window_start), String(inventory.departure_window_end))) + '</p>' +
    '<div class="price">' + esc(money(currency, offer.total_client_amount)) + '</div><p class="meta">Offer reference: ' + esc(offerId) + ' · Valid until ' + esc(new Date(String(offer.valid_until)).toLocaleString('en-GB', { timeZone: 'UTC' })) + ' UTC</p></section>' +
    missionReferenceNotice + '<section class="panel"><div class="row"><div><div class="eyebrow">AIRCRAFT</div>' + esc(inventory.aircraft_type) + '</div><div><div class="eyebrow">PASSENGERS</div>' + esc(inventory.requested_seats || 'As requested') + '</div></div><div style="margin-top:20px">' + breakdown + '</div>' +
    '<p class="notice">The operator has reconfirmed availability for this customer-specific offer. Subsequent technical, weather, regulatory or operational events may still affect execution. Mission activation occurs only after payment verification and the required activation controls.</p></section>' + action;
  return pageShell('Your MTLEG Formal Offer | 15D Wings™',
    'Review your customer-specific empty-leg offer, price breakdown, validity and payment instructions.', body, undefined, undefined, true);
}

publicMtlegRouter.get('/mtleg/offer/:offerId', async (req, res) => {
  const admin = getSupabaseAdmin();
  const token = String(req.query.token || '');
  if (!admin) return res.status(503).type('html').send('Offer service temporarily unavailable.');
  const access = await validateOfferToken(admin, req.params.offerId, token);
  if (!access) return res.status(404).type('html').send(pageShell('Offer link unavailable | 15D Wings™',
    'This secure offer link is invalid or expired.', '<section class="hero"><h1>This offer link is unavailable.</h1><p class="muted">Request a fresh link from 15D Wings™.</p></section>', undefined, undefined, true));
  const { data: offer } = await admin.from('empty_leg_offers')
    .select('id,inventory_id,interest_id,converted_mission_id,offer_currency,operator_net_amount,fifteen_d_fee_amount,total_client_amount,vat_amount,payment_processing_amount,pricing_snapshot,payment_method,payment_status,payment_instructions,status,valid_until')
    .eq('id', req.params.offerId).maybeSingle();
  if (!offer) return res.status(404).type('html').send('Offer not found.');
  const { data: inventory } = await admin.from('empty_leg_inventory')
    .select('departure_icao,arrival_icao,departure_window_start,departure_window_end,aircraft_type,expires_at')
    .eq('id', offer.inventory_id).maybeSingle();
  if (!inventory) return res.status(404).type('html').send('Opportunity not found.');
  const { data: interest } = await admin.from('empty_leg_interests').select('requested_seats').eq('id', offer.interest_id).maybeSingle();
  return res.type('html').send(offerHtml(offer as unknown as Record<string, unknown>,
    { ...inventory, requested_seats: interest?.requested_seats } as unknown as Record<string, unknown>, token, req.params.offerId));
});

publicMtlegRouter.post('/mtleg/offer/:offerId/accept', async (req, res) => {
  const admin = getSupabaseAdmin();
  const token = String(req.body?.token || '');
  const access = admin ? await validateOfferToken(admin, req.params.offerId, token) : null;
  if (!admin || !access) return res.status(404).type('html').send('Offer link unavailable.');
  if (String(req.body?.accept_terms || '') !== 'yes') return res.status(400).type('html').send('Offer acceptance acknowledgement is required.');
  const idempotencyKey = String(req.body?.idempotency_key || crypto.randomUUID()).slice(0,160);
  const { error } = await admin.rpc('mtleg_customer_accept_offer', {
    p_offer_id: req.params.offerId, p_token_hash: access.tokenHash, p_idempotency_key: idempotencyKey,
  });
  if (error) return res.status(409).type('html').send(pageShell('Offer acceptance unavailable | 15D Wings™',
    'The offer could not be accepted.', '<section class="hero"><h1>We could not accept this offer.</h1><p class="muted">It may have expired or been withdrawn. Contact 15D Wings™ for assistance.</p></section>', undefined, undefined, true));
  return res.redirect(303, '/mtleg/offer/' + encodeURIComponent(req.params.offerId) + '?token=' + encodeURIComponent(token));
});

publicMtlegRouter.post('/mtleg/offer/:offerId/payment-method', async (req, res) => {
  const admin = getSupabaseAdmin();
  const token = String(req.body?.token || '');
  const access = admin ? await validateOfferToken(admin, req.params.offerId, token) : null;
  if (!admin || !access) return res.status(404).type('html').send('Offer link unavailable.');
  const method = String(req.body?.payment_method || '');
  const config = paymentConfig(method);
  if (!config) return res.status(503).type('html').send(pageShell('Payment instructions unavailable | 15D Wings™',
    'The selected payment method is not configured.', '<section class="hero"><h1>Payment instructions are not available yet.</h1><p class="muted">No funds should be transferred until official payment instructions are displayed in this secure offer page.</p></section>', undefined, undefined, true));
  const { data: offer } = await admin.from('empty_leg_offers')
    .select('id,offer_currency,total_client_amount,valid_until').eq('id', req.params.offerId).maybeSingle();
  if (!offer) return res.status(404).type('html').send('Offer not found.');
  const reference = '15DMTLEG-' + crypto.randomBytes(7).toString('hex').toUpperCase();
  const instructions = {
    ...config,
    amount: Number(offer.total_client_amount),
    currency: offer.offer_currency,
    payment_reference: reference,
    expires_at: offer.valid_until,
  };
  const { error } = await admin.rpc('mtleg_select_payment_method', {
    p_offer_id: req.params.offerId, p_token_hash: access.tokenHash,
    p_payment_method: method, p_payment_reference: reference, p_payment_instructions: instructions,
  });
  if (error) return res.status(409).type('html').send(pageShell('Payment method unavailable | 15D Wings™',
    'The selected payment method could not be issued.', '<section class="hero"><h1>We could not issue payment instructions.</h1><p class="muted">The offer may no longer be valid. Contact 15D Wings™ for assistance.</p></section>', undefined, undefined, true));
  return res.redirect(303, '/mtleg/offer/' + encodeURIComponent(req.params.offerId) + '?token=' + encodeURIComponent(token));
});

publicMtlegRouter.post('/mtleg/offer/:offerId/payment-evidence', async (req, res) => {
  const admin = getSupabaseAdmin();
  const token = String(req.body?.token || '');
  const access = admin ? await validateOfferToken(admin, req.params.offerId, token) : null;
  if (!admin || !access) return res.status(404).type('html').send('Offer link unavailable.');
  const evidenceReference = String(req.body?.evidence_reference || '').trim();
  if (evidenceReference.length < 8 || evidenceReference.length > 240) {
    return res.status(400).type('html').send('Enter a valid bank reference or blockchain transaction hash.');
  }
  const { data: offer } = await admin.from('empty_leg_offers')
    .select('id,interest_id,inventory_id,offer_currency,total_client_amount,payment_method,payment_reference')
    .eq('id', req.params.offerId).maybeSingle();
  if (!offer || !offer.payment_method) return res.status(409).type('html').send('Select an official payment method first.');
  const idempotencyKey = 'mtleg-payment-evidence:' + req.params.offerId + ':' + crypto.createHash('sha256').update(evidenceReference).digest('hex').slice(0,32);
  const { error } = await admin.rpc('mtleg_record_payment_evidence', {
    p_offer_id: req.params.offerId, p_token_hash: access.tokenHash,
    p_payment_method: offer.payment_method, p_evidence_reference: evidenceReference,
    p_idempotency_key: idempotencyKey,
  });
  if (error) return res.status(409).type('html').send(pageShell('Payment evidence not accepted | 15D Wings™',
    'Payment evidence could not be recorded.', '<section class="hero"><h1>We could not record that payment reference.</h1><p class="muted">Check the reference and offer validity, then try again.</p></section>', undefined, undefined, true));

  const [{ data: inventory }, { data: interest }] = await Promise.all([
    admin.from('empty_leg_inventory').select('id,public_reference,organisation_id,operator_id,region_id,departure_icao,arrival_icao').eq('id', offer.inventory_id).maybeSingle(),
    admin.from('empty_leg_interests').select('requester_email,requester_name,broker_id').eq('id', offer.interest_id).maybeSingle(),
  ]);
  const reference = String(inventory?.public_reference || req.params.offerId);
  const summary = 'Payment evidence has been submitted for MTLEG offer ' + req.params.offerId + '. Amount: ' +
    money(String(offer.offer_currency), offer.total_client_amount) + '. The evidence is awaiting independent Strategic Authority verification.';

  const saEmails = String(process.env.MTLEG_STRATEGIC_AUTHORITY_NOTIFICATION_EMAILS || '')
    .split(/[;,]/).map(value => value.trim()).filter(value => EMAIL_PATTERN.test(value));
  for (const email of saEmails) {
    await enqueueMtlegNotification(admin, {
      eventType: 'MTLEG_PAYMENT_EVIDENCE_RECEIVED', recipientType: 'STRATEGIC_AUTHORITY',
      recipientEmail: email, title: 'MTLEG payment evidence requires verification',
      message: summary, actionPath: '/settlements', resourceType: 'MTLEG_OFFER', resourceId: String(offer.id),
      dedupeKey: 'mtleg-payment-evidence:' + offer.id + ':authority:' + email.toLowerCase(),
      email: {
        subject: '15D Wings™ | MTLEG payment evidence requires verification',
        heading: 'A customer submitted MTLEG payment evidence.',
        summary: summary + ' Evidence reference: ' + evidenceReference,
        reference, actionUrl: String(process.env.MTLEG_STRATEGIC_AUTHORITY_WORKSPACE_URL || '').trim() || null,
        actionLabel: 'OPEN STRATEGIC AUTHORITY',
      },
    });
  }

  if (inventory) {
    const { data: staff } = await admin.from('icc_staff')
      .select('auth_user_id').eq('account_status','ACTIVE').eq('employment_status','ACTIVE');
    for (const member of staff || []) {
      if (!member.auth_user_id) continue;
      const { data: allowed } = await admin.rpc('icc_user_has_permission', {
        p_user_id: member.auth_user_id, p_permission_code: 'finance.reconcile', p_region_id: inventory.region_id,
      });
      if (allowed !== true) continue;
      const { data: user } = await admin.auth.admin.getUserById(String(member.auth_user_id));
      const email = String(user?.user?.email || '').trim();
      await enqueueMtlegNotification(admin, {
        eventType: 'MTLEG_PAYMENT_EVIDENCE_RECEIVED', recipientType: 'ICC',
        recipientUserId: String(member.auth_user_id), recipientEmail: email || null,
        title: 'MTLEG payment evidence submitted',
        message: 'Payment evidence for ' + inventory.departure_icao + ' to ' + inventory.arrival_icao + ' is awaiting Strategic Authority verification.',
        actionPath: '/v1/icc/empty-legs/' + inventory.id, resourceType: 'MTLEG_OFFER', resourceId: String(offer.id),
        dedupeKey: 'mtleg-payment-evidence:' + offer.id + ':icc:' + member.auth_user_id,
        email: email ? {
          subject: '15D Wings™ | MTLEG payment evidence submitted',
          heading: 'MTLEG payment evidence has been submitted.',
          summary, reference,
          actionUrl: String(process.env.MTLEG_ICC_WORKSPACE_URL || '').trim() || null,
          actionLabel: 'OPEN ICC WORKSPACE',
        } : null,
      });
    }
    const [{ data: org }, { data: operator }] = await Promise.all([
      admin.from('organisations').select('business_email').eq('id', inventory.organisation_id).maybeSingle(),
      admin.from('operators').select('auth_user_id,user_id,contact_email').eq('id', inventory.operator_id).maybeSingle(),
    ]);
    const operatorEmail = String(operator?.contact_email || org?.business_email || '').trim();
    await enqueueMtlegNotification(admin, {
      eventType: 'MTLEG_PAYMENT_EVIDENCE_RECEIVED', recipientType: 'OPERATOR',
      recipientUserId: String(operator?.auth_user_id || operator?.user_id || '') || null,
      recipientEmail: operatorEmail || null, recipientOrganisationId: inventory.organisation_id,
      title: 'Customer submitted payment evidence',
      message: 'The customer submitted payment evidence. The payment is not verified yet; do not treat the mission as activated.',
      actionPath: '/empty-legs', resourceType: 'MTLEG_OFFER', resourceId: String(offer.id),
      dedupeKey: 'mtleg-payment-evidence:' + offer.id + ':operator',
      email: operatorEmail ? {
        subject: '15D Wings™ | Customer payment evidence received',
        heading: 'The customer submitted payment evidence.',
        summary: 'The evidence is pending independent Strategic Authority verification. No mission activation or operator settlement has occurred.',
        reference, actionUrl: String(process.env.APP_URL || '').trim() || null,
        actionLabel: 'OPEN OPERATOR WORKSPACE',
      } : null,
    });
  }
  if (interest?.requester_email) {
    await enqueueMtlegNotification(admin, {
      eventType: 'MTLEG_PAYMENT_EVIDENCE_RECEIVED', recipientType: 'CLIENT',
      recipientEmail: interest.requester_email,
      title: 'Payment evidence received',
      message: 'Your payment evidence has been received and is awaiting independent verification.',
      actionPath: '/mtleg/offer/' + offer.id, resourceType: 'MTLEG_OFFER', resourceId: String(offer.id),
      dedupeKey: 'mtleg-payment-evidence:' + offer.id + ':client',
      email: {
        subject: '15D Wings™ | Payment evidence received',
        heading: 'We have received your payment evidence.',
        summary: 'Your payment reference has been recorded. Strategic Authority must independently verify settlement before mission activation.',
        reference, actionUrl: publicBase(req) ? new URL('/mtleg/offer/' + offer.id + '?token=' + encodeURIComponent(token), publicBase(req)!).toString() : null,
        actionLabel: 'VIEW OFFER STATUS',
      },
    });
  }
  try { await dispatchMtlegNotificationOutbox(admin, 40); } catch (error) {
    console.error('[15D MTLEG] Payment evidence notifications deferred to retry.', {
      offerId: offer.id, message: error instanceof Error ? error.message : String(error),
    });
  }
  return res.redirect(303, '/mtleg/offer/' + encodeURIComponent(req.params.offerId) + '?token=' + encodeURIComponent(token));
});
