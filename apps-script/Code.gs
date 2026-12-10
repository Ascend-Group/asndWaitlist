/**
 * ASND Waitlist — Google Apps Script Backend
 *
 * Appends signups to the ASND waitlist Google Sheet.
 *
 * Every value is checked and made inert before it reaches the Sheet:
 * a cell that starts with = + - @ is stored as plain text, never as a formula.
 *
 * Styled with ASND brand colors (#012F4F), bold white typography,
 * frozen headers, and auto-sized column widths.
 */

var SPREADSHEET_ID = '1v2C0wsKV0bdCR31XeVSRb35TU7UaDO-hLMRPH4UM7ws';
var SHEET_NAME = 'Waitlist';

var HEADERS = [
  'Submitted At',
  'Role',
  'First Name',
  'Last Name',
  'Email',
  'Phone Number',
  'Portfolio / Link',
  'Message',
  'Source'
];

var ROLES = { creator: 'Creator', brand: 'Brand', agency: 'Agency' };
var MAX_LEN = { name: 80, email: 254, phone: 32, link: 300, message: 1000, source: 60 };
var EMAIL_RE = /^[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[A-Za-z]{2,}$/;
var PER_MINUTE_LIMIT = 30;     // signups accepted per minute, across everyone
var PER_EMAIL_COOLDOWN = 600;  // seconds before the same email is processed again
var DEFAULT_TOKEN = 'asnd-waitlist'; // public deterrent only; matches the site

function doPost(e) {
  try {
    var raw = (e && e.postData && e.postData.contents) || '';
    if (raw.length > 8000) return json({ ok: false, error: 'invalid' });

    var body;
    try { body = JSON.parse(raw || '{}'); } catch (err) { return json({ ok: false, error: 'invalid' }); }
    if (!body || typeof body !== 'object') return json({ ok: false, error: 'invalid' });

    // Shared token. It ships in the page, so it only stops casual scripted posts.
    var expected = PropertiesService.getScriptProperties().getProperty('TOKEN') || DEFAULT_TOKEN;
    if (String(body.token || '') !== expected) return json({ ok: false, error: 'invalid' });

    // Honeypot: a hidden field people never fill. Pretend success so bots move on.
    if (clean(body.company, 200) || clean(body.website, 200)) return json({ ok: true });

    var email = clean(body.email, MAX_LEN.email).toLowerCase();
    if (!EMAIL_RE.test(email)) return json({ ok: false, error: 'email_invalid' });

    var roleKey = clean(body.role, 20).toLowerCase();
    var role = ROLES[roleKey];
    if (!role) return json({ ok: false, error: 'role_invalid' });

    var firstName = clean(body.first_name, MAX_LEN.name);
    var lastName = clean(body.last_name, MAX_LEN.name);
    if (!firstName) return json({ ok: false, error: 'name_required' });

    var phone = cleanPhone(body.phone_number || body.whatsapp || body.phone);
    var link = clean(body.instagram || body.link, MAX_LEN.link).replace(/^@+/, '');
    var message = clean(body.message, MAX_LEN.message);
    var source = clean(body.source, MAX_LEN.source) || 'Website Waitlist';

    // Rate limits. Apps Script can't see the sender's IP, so the cap is global,
    // plus a cooldown per email address.
    var cache = CacheService.getScriptCache();
    var emailKey = 'e:' + Utilities.base64EncodeWebSafe(
      Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, email));
    if (cache.get(emailKey)) return json({ ok: true, duplicate: true });

    var lock = LockService.getScriptLock();
    if (!lock.tryLock(10000)) return json({ ok: false, error: 'busy' });
    try {
      var minuteKey = 'm:' + Math.floor(Date.now() / 60000);
      var count = Number(cache.get(minuteKey) || 0);
      if (count >= PER_MINUTE_LIMIT) return json({ ok: false, error: 'busy' });
      cache.put(minuteKey, String(count + 1), 120);

      var sheet = getSheet();
      if (emailExists(sheet, email)) {
        cache.put(emailKey, '1', PER_EMAIL_COOLDOWN);
        return json({ ok: true, duplicate: true });
      }

      sheet.appendRow([
        Utilities.formatDate(new Date(), Session.getScriptTimeZone() || 'GMT', 'yyyy-MM-dd HH:mm:ss'),
        role,
        safe(firstName),
        safe(lastName),
        safe(email),
        safe(phone),
        safe(link),
        safe(message),
        safe(source)
      ]);
      cache.put(emailKey, '1', PER_EMAIL_COOLDOWN);

      var newRow = sheet.getLastRow();
      sheet.setRowHeight(newRow, 34);
      var rowRange = sheet.getRange(newRow, 1, 1, HEADERS.length);
      rowRange.setVerticalAlignment('middle');
      rowRange.setFontFamily('Inter');
      rowRange.setFontSize(10);
    } finally {
      lock.releaseLock();
    }

    return json({ ok: true, action: 'added' });
  } catch (err) {
    // Details go to the script's own log (Executions), never to the visitor.
    console.error('waitlist doPost failed: ' + (err && err.stack ? err.stack : err));
    return json({ ok: false, error: 'server_error' });
  }
}

// Strip control and text-direction characters, collapse whitespace, cap length.
function clean(v, max) {
  var s = String(v == null ? '' : v);
  s = s.replace(/[\u0000-\u001F\u007F​-‏‪-‮⁦-⁩﻿]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > max) s = s.slice(0, max);
  return s;
}

// A cell starting with one of these is read by Sheets/Excel as a formula.
// The leading apostrophe makes Sheets store it as plain text and is not shown.
function safe(v) {
  var s = String(v == null ? '' : v);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function cleanPhone(v) {
  var s = clean(v, MAX_LEN.phone).replace(/^'+/, '');
  if (!s) return '';
  if (!/^\+?[0-9 ()\-.]{4,}$/.test(s)) return '';
  return s;
}

// Health check on GET. Reveals nothing about the Sheet and changes nothing.
function doGet() {
  return json({ ok: true, service: 'asnd-waitlist' });
}

function getSheet() {
  var ss;
  try {
    ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  } catch (err) {
    ss = SpreadsheetApp.getActiveSpreadsheet();
  }

  // Look for 'Waitlist' (case-insensitive)
  var sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    var sheets = ss.getSheets();
    for (var i = 0; i < sheets.length; i++) {
      if (sheets[i].getName().toLowerCase() === SHEET_NAME.toLowerCase()) {
        sheet = sheets[i];
        break;
      }
    }
  }
  if (!sheet) sheet = ss.getSheets()[0];

  // If empty or has old snake_case headers, apply styled header row
  var lastRow = sheet.getLastRow();
  if (lastRow === 0) {
    formatSheetHeader(sheet);
  } else {
    var firstVal = sheet.getRange(1, 1).getValue();
    if (String(firstVal).toLowerCase().includes('submitted_at')) {
      formatSheetHeader(sheet);
    }
  }

  return sheet;
}

// Applies ASND Navy (#012F4F), crisp white text, frozen top row, and modern column widths
function formatSheetHeader(sheet) {
  var range = sheet.getRange(1, 1, 1, HEADERS.length);
  range.setValues([HEADERS]);
  range.setBackground('#012F4F'); // ASND Deep Navy
  range.setFontColor('#FFFFFF');  // Clean white
  range.setFontFamily('Inter');
  range.setFontSize(11);
  range.setFontWeight('bold');
  range.setHorizontalAlignment('left');
  range.setVerticalAlignment('middle');
  sheet.setRowHeight(1, 44);
  sheet.setFrozenRows(1);

  // Set proportional column widths
  var widths = [170, 110, 130, 130, 220, 165, 220, 280, 140];
  for (var i = 0; i < widths.length; i++) {
    sheet.setColumnWidth(i + 1, widths[i]);
  }

  // Ensure Phone Number column (Col 6) is formatted as Plain Text '@'
  var maxRows = Math.max(sheet.getMaxRows() - 1, 1);
  sheet.getRange(2, 6, maxRows, 1).setNumberFormat('@');
}

// Menu inside Google Sheets to easily re-apply header styling anytime
function onOpen() {
  try {
    SpreadsheetApp.getUi()
      .createMenu('ASND Waitlist')
      .addItem('Apply Brand Styling to Header', 'formatSheet')
      .addToUi();
  } catch (e) {}
}

function formatSheet() {
  var sheet = getSheet();
  formatSheetHeader(sheet);
}

function emailExists(sheet, email) {
  var last = sheet.getLastRow();
  if (last < 2) return false;
  // Column 5 = Email
  var values = sheet.getRange(2, 5, last - 1, 1).getValues();
  var needle = email.toLowerCase();
  for (var i = 0; i < values.length; i++) {
    if (String(values[i][0]).trim().toLowerCase() === needle) return true;
  }
  return false;
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}
