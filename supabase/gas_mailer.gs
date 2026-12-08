/**
 * 15D WINGS — authenticated Google Apps Script mail adapter.
 * Deploy as Web App: Execute as Me; access Anyone.
 * Script Property GAS_MAIL_SECRET is REQUIRED (minimum 32 characters).
 */
function jsonResponse(payload) {
  return ContentService.createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}

function constantTimeEqual(a, b) {
  a = String(a || '');
  b = String(b || '');
  if (!a || a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function validRecipients(value) {
  var list = String(value || '').split(',').map(function(v) { return v.trim(); }).filter(Boolean);
  if (!list.length) return false;
  return list.every(function(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v); });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var expectedSecret = PropertiesService.getScriptProperties().getProperty('GAS_MAIL_SECRET') || '';
    if (expectedSecret.length < 32 || !constantTimeEqual(body.secret, expectedSecret)) {
      return jsonResponse({ ok: false, error: 'UNAUTHORIZED' });
    }

    var to = String(body.to || '').trim();
    var subject = String(body.subject || '').trim();
    if (!validRecipients(to) || !subject || subject.length > 250) {
      return jsonResponse({ ok: false, error: 'INVALID_RECIPIENT_OR_SUBJECT' });
    }
    var cc = body.cc ? String(body.cc).trim() : '';
    var bcc = body.bcc ? String(body.bcc).trim() : '';
    if ((cc && !validRecipients(cc)) || (bcc && !validRecipients(bcc))) {
      return jsonResponse({ ok: false, error: 'INVALID_CC_OR_BCC' });
    }
    var textBody = String(body.text || body.body || '');
    var htmlBody = String(body.html || body.htmlBody || textBody);
    if (!textBody && !htmlBody) return jsonResponse({ ok: false, error: 'EMPTY_MESSAGE' });
    if (textBody.length > 100000 || htmlBody.length > 200000) {
      return jsonResponse({ ok: false, error: 'MESSAGE_TOO_LARGE' });
    }

    var requestId = String(body.request_id || '');
    var idempotencyKey = String(body.idempotency_key || requestId || '');
    if (idempotencyKey) {
      lock.waitLock(10000);
      var props = PropertiesService.getScriptProperties();
      var key = 'MAIL_SENT_' + Utilities.base64EncodeWebSafe(
        Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, idempotencyKey)
      ).slice(0, 40);
      if (props.getProperty(key)) {
        return jsonResponse({ ok: true, duplicate: true, message_id: props.getProperty(key) });
      }
      var messageId = Utilities.getUuid();
      MailApp.sendEmail({
        to: to,
        cc: cc,
        bcc: bcc,
        subject: subject,
        body: textBody || 'This message requires an HTML-capable email client.',
        htmlBody: htmlBody,
        name: '15D Wings Operations Control'
      });
      props.setProperty(key, messageId);
      return jsonResponse({ ok: true, message_id: messageId, accepted_at: new Date().toISOString() });
    }

    var id = Utilities.getUuid();
    MailApp.sendEmail({
      to: to, cc: cc, bcc: bcc, subject: subject,
      body: textBody || 'This message requires an HTML-capable email client.',
      htmlBody: htmlBody, name: '15D Wings Operations Control'
    });
    return jsonResponse({ ok: true, message_id: id, accepted_at: new Date().toISOString() });
  } catch (err) {
    return jsonResponse({ ok: false, error: 'MAIL_RELAY_FAILURE', detail: String(err) });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}