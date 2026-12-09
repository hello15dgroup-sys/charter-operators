/**
 * 15D WINGS — authenticated Google Apps Script transactional mail adapter.
 * Deploy as Web App: Execute as Me; access Anyone.
 * Script Property GAS_MAIL_SECRET is REQUIRED (minimum 32 characters).
 * Requests are HMAC-SHA256 signed by the Cloudflare Worker and time-bound.
 */
function jsonResponse(payload) {
  return ContentService.createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}
function constantTimeEqual(a, b) {
  a = String(a || ''); b = String(b || '');
  if (!a || a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function hexBytes(bytes) {
  return bytes.map(function(b) { return ('0' + ((b + 256) % 256).toString(16)).slice(-2); }).join('');
}
function validRecipients(value) {
  var list = String(value || '').split(',').map(function(v) { return v.trim(); }).filter(Boolean);
  return list.length > 0 && list.every(function(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v); });
}
function doGet() {
  var secret = PropertiesService.getScriptProperties().getProperty('GAS_MAIL_SECRET') || '';
  return jsonResponse({
    ok: true,
    service: '15d-occ-gas-mailer',
    secret_configured: secret.length >= 32
  });
}
function doPost(e) {
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    var raw = (e && e.postData && e.postData.contents) || '';
    if (!raw || raw.length > 200000) return jsonResponse({ ok: false, error: 'INVALID_BODY' });
    var body = JSON.parse(raw);
    var auth = body.auth || {};
    delete body.auth;

    var secret = PropertiesService.getScriptProperties().getProperty('GAS_MAIL_SECRET') || '';
    if (secret.length < 32) return jsonResponse({ ok: false, error: 'RELAY_NOT_CONFIGURED' });
    var timestamp = Number(auth.timestamp);
    var nonce = String(auth.nonce || '');
    var signature = String(auth.signature || '');
    if (!Number.isFinite(timestamp) || Math.abs(Date.now() - timestamp) > 300000 ||
        !/^[a-f0-9]{48}$/i.test(nonce) || !/^[a-f0-9]{64}$/i.test(signature)) {
      return jsonResponse({ ok: false, error: 'INVALID_OR_EXPIRED_AUTH' });
    }
    var canonical = String(timestamp) + '.' + nonce + '.' + JSON.stringify(body);
    var expected = hexBytes(
      Utilities.computeHmacSha256Signature(canonical, secret, Utilities.Charset.UTF_8)
    );
    if (!constantTimeEqual(signature.toLowerCase(), expected.toLowerCase())) {
      return jsonResponse({ ok: false, error: 'UNAUTHORIZED' });
    }

    lock.waitLock(10000);
    locked = true;
    var props = PropertiesService.getScriptProperties();
    var cache = CacheService.getScriptCache();
    var nonceKey = 'OCC_NONCE_' + nonce;
    if (cache.get(nonceKey)) return jsonResponse({ ok: false, error: 'REPLAY_DETECTED' });
    cache.put(nonceKey, '1', 600);

    var to = String(body.to || '').trim();
    var cc = String(body.cc || '').trim();
    var bcc = String(body.bcc || '').trim();
    var subject = String(body.subject || '').trim();
    var textBody = String(body.text || body.body || '');
    var htmlBody = String(body.html || body.htmlBody || textBody);
    if (!validRecipients(to) || (cc && !validRecipients(cc)) || (bcc && !validRecipients(bcc)) ||
        !subject || subject.length > 250 || textBody.length > 100000 || htmlBody.length > 150000 ||
        (!textBody && !htmlBody)) {
      return jsonResponse({ ok: false, error: 'INVALID_MESSAGE_FIELDS' });
    }

    var idempotency = String(body.idempotency_key || body.request_id || '');
    var idempotencyKey = idempotency
      ? 'OCC_MAIL_' + Utilities.base64EncodeWebSafe(
          Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, idempotency, Utilities.Charset.UTF_8)
        ).slice(0, 40)
      : '';
    if (idempotencyKey) {
      var previous = props.getProperty(idempotencyKey);
      if (previous) return jsonResponse({ ok: true, duplicate: true, message_id: previous.split('|').pop() });
    }

    var recipientCount = to.split(',').filter(Boolean).length +
      (cc ? cc.split(',').filter(Boolean).length : 0) +
      (bcc ? bcc.split(',').filter(Boolean).length : 0);
    if (MailApp.getRemainingDailyQuota() < recipientCount) {
      return jsonResponse({ ok: false, error: 'MAIL_QUOTA_EXHAUSTED' });
    }

    var messageId = Utilities.getUuid();
    var mailOptions = {
      to: to,
      subject: subject,
      body: textBody || 'This message requires an HTML-capable email client.',
      htmlBody: htmlBody,
      name: '15D Wings Operations Control'
    };
    if (cc) mailOptions.cc = cc;
    if (bcc) mailOptions.bcc = bcc;
    MailApp.sendEmail(mailOptions);
    if (idempotencyKey) {
      props.setProperty(idempotencyKey, String(Date.now()) + '|' + messageId);
      var allProps = props.getProperties();
      var keys = Object.keys(allProps).filter(function(k) { return k.indexOf('OCC_MAIL_') === 0; });
      if (keys.length > 1000) {
        keys.sort(function(a, b) {
          return Number((allProps[a] || '0').split('|')[0] || 0) - Number((allProps[b] || '0').split('|')[0] || 0);
        });
        keys.slice(0, keys.length - 800).forEach(function(k) { props.deleteProperty(k); });
      }
    }
    return jsonResponse({
      ok: true, message_id: messageId, accepted: true,
      accepted_at: new Date().toISOString(), template: String(body.template || 'CUSTOM')
    });
  } catch (err) {
    return jsonResponse({ ok: false, error: 'MAIL_RELAY_FAILURE', detail: String(err && err.message || err) });
  } finally {
    if (locked) { try { lock.releaseLock(); } catch (_) {} }
  }
}
