/**
 * 15D WINGS™ — GAS MAIL RELAY (SECRET-FREE DIRECT JSON)
 *
 * Setup (2 steps):
 * 1. In the Apps Script editor toolbar, select `authorizeMailer` and click Run -> Review permissions -> Allow.
 * 2. Deploy -> Manage deployments -> Edit (or New deployment) -> Web app:
 *    - Execute as: Me
 *    - Who has access: Anyone
 */

var CONFIG = {
  FROM_ADDRESS: 'ops@15dwings.com.ng',
  FROM_NAME: '15D Wings™',
  MAX_HTML_CHARS: 180000,
  MAX_TEXT_CHARS: 90000,
  MAX_SUBJECT_CHARS: 240,
  MAX_ATTACHMENT_BYTES: 4194304,
  MIN_QUOTA_RESERVE: 2,
  IDEMPOTENCY_PREFIX: 'mail_idem_'
};

function authorizeMailer() {
  var quota = MailApp.getRemainingDailyQuota();
  var aliases = [];
  try {
    aliases = GmailApp.getAliases();
  } catch (e) {}
  Logger.log('Authorized. Remaining quota: ' + quota + ', aliases: ' + JSON.stringify(aliases));
  return { ok: true, remainingQuota: quota, aliases: aliases };
}

function doGet() {
  return jsonOutput({
    ok: true,
    result: 'accepted',
    status: 'active',
    service: '15D Wings™ Mail Relay',
    version: '3.2-attachments',
    sender: CONFIG.FROM_ADDRESS
  });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    var raw = e && e.postData && e.postData.contents;
    if (!raw || raw.length > 12000000) {
      return jsonOutput({ ok: false, result: 'rejected', code: 'INVALID_BODY' });
    }

    var body = JSON.parse(raw);
    var payload = typeof body.payload === 'string' ? JSON.parse(body.payload) : body;
    var normalized = normalizePayload_(payload);

    lock.waitLock(20000);
    var cache = CacheService.getScriptCache();
    var idemKey = CONFIG.IDEMPOTENCY_PREFIX + safeKey_(normalized.request_id);
    var existing = cache.get(idemKey);
    if (existing) {
      lock.releaseLock();
      return jsonOutput(JSON.parse(existing));
    }

    var recipientCount = normalized.to.length + normalized.cc.length + normalized.bcc.length;
    var remaining = MailApp.getRemainingDailyQuota();
    if (remaining < recipientCount + CONFIG.MIN_QUOTA_RESERVE) {
      lock.releaseLock();
      return jsonOutput({
        ok: false,
        result: 'deferred',
        code: 'DAILY_QUOTA_RESERVE',
        remainingQuota: remaining
      });
    }

    var options = {
      htmlBody: normalized.html_body,
      name: CONFIG.FROM_NAME
    };
    if (normalized.attachments.length) options.attachments = normalized.attachments;

    var activeUser = '';
    try {
      activeUser = String(Session.getActiveUser().getEmail() || '').toLowerCase();
    } catch (ignored) {}

    var aliases = [];
    try {
      aliases = GmailApp.getAliases().map(function (a) { return String(a || '').toLowerCase(); });
    } catch (ignored) {}

    var useAlias = activeUser === CONFIG.FROM_ADDRESS.toLowerCase() || aliases.indexOf(CONFIG.FROM_ADDRESS.toLowerCase()) !== -1;
    if (useAlias) {
      options.from = CONFIG.FROM_ADDRESS;
    }

    if (normalized.cc.length) options.cc = normalized.cc.join(',');
    if (normalized.bcc.length) options.bcc = normalized.bcc.join(',');
    if (normalized.reply_to) options.replyTo = normalized.reply_to;

    var plainText = normalized.text_body || 'This message is best viewed in an HTML-capable email client.';
    var sentVia = 'GmailApp';
    try {
      GmailApp.sendEmail(normalized.to.join(','), normalized.subject, plainText, options);
    } catch (gmailErr) {
      // Fallback to MailApp if Gmail alias/settings scope is unavailable on the executing account
      var mailOpts = {
        to: normalized.to.join(','),
        subject: normalized.subject,
        body: plainText,
        htmlBody: normalized.html_body,
        name: CONFIG.FROM_NAME
      };
      if (normalized.attachments.length) mailOpts.attachments = normalized.attachments;
      if (normalized.cc.length) mailOpts.cc = normalized.cc.join(',');
      if (normalized.bcc.length) mailOpts.bcc = normalized.bcc.join(',');
      if (normalized.reply_to) mailOpts.replyTo = normalized.reply_to;
      MailApp.sendEmail(mailOpts);
      sentVia = 'MailApp';
    }

    var result = {
      ok: true,
      accepted: true,
      result: 'accepted',
      request_id: normalized.request_id,
      accepted_at: new Date().toISOString(),
      sender: options.from || activeUser || CONFIG.FROM_ADDRESS,
      transport: sentVia,
      attachments_attached: normalized.attachments.length > 0
    };
    cache.put(idemKey, JSON.stringify(result), 21600);
    lock.releaseLock();

    return jsonOutput(result);
  } catch (err) {
    try {
      if (lock.hasLock()) lock.releaseLock();
    } catch (ignored) {}
    console.error('Mail relay error: ' + String(err));
    return jsonOutput({
      ok: false,
      result: 'rejected',
      code: 'MAIL_RELAY_ERROR',
      message: String(err && err.message ? err.message : err).slice(0, 200)
    });
  }
}

function toEmailArray_(val) {
  if (!val) return [];
  var arr = Array.isArray(val) ? val : String(val).split(',');
  return arr
    .map(function (item) { return String(item || '').trim(); })
    .filter(Boolean);
}

function normalizePayload_(p) {
  if (!p || typeof p !== 'object') throw new Error('INVALID_PAYLOAD');

  var to = toEmailArray_(p.to);
  var cc = toEmailArray_(p.cc);
  var bcc = toEmailArray_(p.bcc);

  if (to.length === 0) throw new Error('MISSING_TO_RECIPIENT');
  to.concat(cc, bcc).forEach(function (email) {
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error('INVALID_EMAIL: ' + email);
    }
  });

  var subject = String(p.subject || '').trim();
  if (!subject || subject.length > CONFIG.MAX_SUBJECT_CHARS) throw new Error('INVALID_SUBJECT');

  var textBody = String(p.text_body || p.text || p.body || '').trim();
  var htmlBody = String(p.html_body || p.html || p.htmlBody || textBody).trim();
  if (!htmlBody || htmlBody.length > CONFIG.MAX_HTML_CHARS) throw new Error('INVALID_HTML_BODY');
  if (textBody.length > CONFIG.MAX_TEXT_CHARS) throw new Error('INVALID_TEXT_BODY');

  var rawAttachments = Array.isArray(p.attachments) ? p.attachments.slice(0, 2) : [];
  var attachments = rawAttachments.map(function (item) {
    if (!item || typeof item !== 'object') throw new Error('INVALID_ATTACHMENT');
    var filename = String(item.filename || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
    var mime = String(item.mime_type || '').toLowerCase();
    var encoded = String(item.content_base64 || '');
    if (!filename || ['text/html', 'application/pdf', 'image/png', 'image/jpeg'].indexOf(mime) === -1) {
      throw new Error('INVALID_ATTACHMENT_METADATA');
    }
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length > 5600000) {
      throw new Error('INVALID_ATTACHMENT_ENCODING_OR_SIZE');
    }
    var bytes = Utilities.base64Decode(encoded);
    if (!bytes.length || bytes.length > CONFIG.MAX_ATTACHMENT_BYTES) throw new Error('ATTACHMENT_TOO_LARGE');
    return Utilities.newBlob(bytes, mime, filename);
  });

  var requestId = String(p.request_id || p.idempotency_key || Utilities.getUuid()).trim();

  return {
    request_id: requestId,
    to: to,
    cc: cc,
    bcc: bcc,
    subject: subject,
    html_body: htmlBody,
    text_body: textBody || 'This message is best viewed in an HTML-capable email client.',
    attachments: attachments,
    reply_to: p.reply_to || p.replyTo || null
  };
}

function safeKey_(key) {
  return Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(key))
  ).slice(0, 40);
}

function jsonOutput(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
