/**
 * 15D WINGS — Google Apps Script (GAS) Mail Relay
 *
 * Deploy as Web App:
 *   Execute as: Me
 *   Who has access: Anyone (requests are verified with GAS_MAIL_SECRET)
 *
 * Add the resulting /exec Web App URL into AI Studio Secrets as:
 *   GAS_MAIL_WEBHOOK_URL = https://script.google.com/macros/s/.../exec
 * Optionally set Script Property GAS_MAIL_SECRET matching your Secrets value.
 */
function doPost(e) {
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var expectedSecret = PropertiesService.getScriptProperties().getProperty('GAS_MAIL_SECRET');
    if (expectedSecret && body.secret !== expectedSecret) {
      return ContentService
        .createTextOutput(JSON.stringify({ ok: false, error: 'UNAUTHORIZED' }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    if (!body.to || !body.subject) {
      return ContentService
        .createTextOutput(JSON.stringify({ ok: false, error: 'MISSING_TO_OR_SUBJECT' }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    MailApp.sendEmail({
      to: String(body.to),
      subject: String(body.subject),
      body: String(body.text || ''),
      htmlBody: String(body.html || body.text || ''),
      name: '15D Wings Operations Control'
    });

    return ContentService
      .createTextOutput(JSON.stringify({ ok: true, sent_to: body.to, template: body.template || 'CUSTOM' }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService
      .createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}
