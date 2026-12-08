const express              = require('express');
const router               = express.Router();

function formatReceived(dateStr) {
  try {
    const d = new Date(dateStr);
    const dd  = String(d.getDate()).padStart(2, '0');
    const mm  = String(d.getMonth() + 1).padStart(2, '0');
    const hh  = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${dd}.${mm} ${hh}:${min}`;
  } catch {
    return dateStr || '';
  }
}
const { isAuthorized, checkConnection, fetchRecentEmails, unmarkSeen, fetchEmailsMatching, fetchAttachmentText, fetchMessage } = require('../core/imapMail');
const { extractAll, extractPlatePairs, extractPlates, stripHtml, waybillWeightKg, extractWeight, bareTonnesKg, MAX_TRUCK_KG } = require('../core/emailExtract');
const { extractOrders } = require('../core/aiExtract');
const { deliveryFromText } = require('../core/cmr');
const { applyPlateChange } = require('../core/plateChange');

// S59: the open truck (today / yesterday) a later email corrects: same company (sender's domain),
// shares a plate with it, names more plates or a different trailer — never fewer (a reply that
// only mentions the tractor changes nothing). More than one candidate → not sure, none.
// days: where to look — today and yesterday, or the later day a truck's email gives.
function plateCorrectionFor(plates, from, days = [orderStore.daysAgo(0), ...orderStore.previousDays()]) {
  const dom = s => ((String(s || '').match(/<([^>]+)>/) || [, s || ''])[1].split('@')[1] || '').trim().toLowerCase();
  const norm = p => String(p).replace(/[^\p{L}\d]/gu, '').toLowerCase();
  const mine = plates.map(norm).filter(Boolean);
  const d = dom(from);
  if (!d || !mine.length) return null;
  const hits = days.flatMap(day => orderStore.listOrders(day)).filter(o => {
    if (orderStore.CLOSED_STATES.includes(o.state) || dom(o.email?.from) !== d) return false;
    const theirs = String(o.plate || '').split(/\/+/).map(norm).filter(Boolean);
    if (!theirs.some(p => mine.includes(p))) return false;
    if (mine.join('') === theirs.join('') || mine.length < theirs.length) return false;
    return !mine.every(p => theirs.includes(p));
  });
  return hits.length === 1 ? hits[0] : null;
}

// S64c: the later day of an open truck this email (without a day of its own) is about — same
// company, a shared plate — when nothing open today or yesterday shares a plate with it. One day
// only; otherwise null (today, as before).
function laterDayFor(plates, from) {
  const dom = s => ((String(s || '').match(/<([^>]+)>/) || [, s || ''])[1].split('@')[1] || '').trim().toLowerCase();
  const norm = p => String(p).replace(/[^\p{L}\d]/gu, '').toLowerCase();
  const mine = plates.map(norm).filter(Boolean);
  const d = dom(from);
  if (!d || !mine.length) return null;
  const about = o => !orderStore.CLOSED_STATES.includes(o.state) && dom(o.email?.from) === d
    && String(o.plate || '').split(/\/+/).map(norm).some(p => mine.includes(p));
  if ([orderStore.daysAgo(0), ...orderStore.previousDays()].some(day => orderStore.listOrders(day).some(about))) return null;
  const days = [...new Set(orderStore.listFuture().filter(about).map(o => orderStore.dateOf(o.id)))];
  return days.length === 1 ? days[0] : null;
}

// Owner, 2026-12-02: "if we have an email sent today for an order from yesterday it should
// automatically be moved to today." The "From yesterday → today" button, done by the intake: an
// email sent today (no later day of its own) from the same company names a truck of yesterday
// that is still open, and nothing open today shares a plate with it. That truck is taken to
// today: yesterday's record is cancelled, and this email's order becomes today's, with yesterday's
// details where the new email leaves them out and its PRK draft (Ruošiamas) carried along.
// Left alone (as before): a submitted PRK, a draft whose plates differ from the email's, a
// truck from KIPIS, an email from an earlier day, more than one match, and senders that are not
// confirmed (senders are spoofable — SECURITY.md; the operator still has the button).
// Returns the `released` object the intake carries (as a truck off the waiting list), or null.
function autoFromYesterday(order, email) {
  if (!isConfirmed(email.from)) return null;
  const sent = email.date ? new Date(email.date) : null;
  if (!sent || isNaN(sent) || todayString(sent) !== todayString()) return null;
  const dom = s => ((String(s || '').match(/<([^>]+)>/) || [, s || ''])[1].split('@')[1] || '').trim().toLowerCase();
  const norm = p => String(p).replace(/[^\p{L}\d]/gu, '').toLowerCase();
  const mine = order.plates.map(norm).filter(Boolean);
  const d = dom(email.from);
  if (!d || !mine.length) return null;
  const about = o => !orderStore.CLOSED_STATES.includes(o.state) && dom(o.email?.from) === d
    && String(o.plate || '').split(/\/+/).map(norm).some(p => mine.includes(p));
  if (orderStore.listOrders(orderStore.daysAgo(0)).some(about)) return null;
  const hits = orderStore.previousDays().flatMap(day => orderStore.listOrders(day)).filter(about);
  if (hits.length !== 1) return null;
  const o = hits[0];
  if (o.email?.from === 'KIPIS' || String(o.email?.messageId || '') === String(email.id || '')) return null;
  const prkDraft = o.docs?.PRK?.number && o.state === 'drafted' && /ruošiamas/i.test(o.docs.PRK.status || '');
  if (o.docs?.PRK?.number && !prkDraft) return null;
  const theirs = String(o.plate || '').split(/\/+/).map(norm).filter(Boolean);
  if (prkDraft && mine.join('') !== theirs.join('')) return null;   // the draft holds the old plates

  // What the new email leaves out comes from yesterday's truck (a "it comes today" note often
  // names only the plate).
  const { excelRow } = require('../core/dispatchEmail');
  const row = excelRow(orderStore.dateOf(o.id), o.plateNorm) || {};
  if (!order.cargo) { order.cargo = o.cargo || ''; order.bulk = !!o.bulk; }
  if (!order.weight && !order.bulk) order.weight = o.weight || '';
  if (!order.driver) order.driver = row.Driver || '';
  if (!order.unloading) order.unloading = o.unloading || '';

  const was = o.state, gatePass = gatePassOf(o);
  orderStore.setState(o.id, 'cancelled', { actor: 'intake', detail: `taken to today (${todayString()}) — "${email.subject}" of ${formatReceived(email.date)} is about it; ${prkDraft ? `its PRK draft ${o.docs.PRK.number} goes with it` : "filed again through today's intake"}` });
  console.log(`From yesterday: ${o.plate} (${o.id}) taken to today automatically — "${email.subject}" was sent today`);
  return { auto: true, fromYesterday: o.id, date: orderStore.dateOf(o.id), restore: was,
    ...(prkDraft ? { prk: { number: o.docs.PRK.number, status: o.docs.PRK.status }, loadsFrom: o.loadsFrom || null } : {}),
    ...gatePass };
}

// A gate pass already ordered for a truck of yesterday (its dispatch email sent, state
// gate_pass_ordered): taken to today with it, so today's order waits for the loaded weight as
// yesterday's did, and the email is not sent again (owner, 2026-12-02, KTB031//TO224 rolled back
// to ready on To today and its weight could not be entered).
function gatePassOf(o) {
  if (!o.dispatchSent && o.state !== 'gate_pass_ordered') return {};
  return { gatePass: { dispatchSent: o.dispatchSent || null, ordered: o.state === 'gate_pass_ordered' } };
}

// The same truck, from the same email, on another day's record that still has PortSystem's own
// Ruošiamas draft: that draft is this order's — no second PRK (owner, 2026-11-30: BAU52524//BAURA27
// was moved from Friday to Monday, Friday's draft 261127-004516-PRK stayed on the cancelled Friday
// record, Monday's order was filed again as 261127-006674-PRK, and both stood in KIPIS). The order
// takes the draft as "taken to today" does; the old record is closed with the note handedOnDraft
// reads, so the filing check (listedPrkFor) and the sync follow the draft to this order.
// A record already submitted or done is another matter — left alone.
function handOnDraftOfSameEmail(tracked) {
  if (tracked.docs?.PRK?.number || !['ready', 'needs_human', 'received', 'failed'].includes(tracked.state)) return null;
  const msg = String(tracked.email?.messageId || '');
  const day = orderStore.dateOf(tracked.id);
  if (!msg) return null;
  const ourDraft = o => {
    const n = o.docs?.PRK?.number;
    return !!n && /^ruošiamas/i.test(o.docs.PRK.status || '')
      && (o.history || []).some(h => /PRK draft saved/.test(h.detail || '') && (h.detail || '').includes(n));
  };
  const from = orderStore.workDays().filter(d => d !== day).flatMap(d => orderStore.listOrders(d)).find(o =>
    o.plateNorm === tracked.plateNorm && String(o.email?.messageId || '') === msg
    && ['drafted', 'cancelled'].includes(o.state) && ourDraft(o) && !orderStore.handedOnDraft(o));
  if (!from) return null;
  const n = from.docs.PRK.number;
  orderStore.attachDocument(tracked.id, { type: 'PRK', number: n, status: from.docs.PRK.status || 'Ruošiamas' }, { actor: 'intake' });
  if (from.loadsFrom && !tracked.loadsFrom) orderStore.setLoadsFrom(tracked.id, from.loadsFrom);
  orderStore.setState(tracked.id, 'drafted', { actor: 'intake', detail: `PRK draft saved (Saugoti): ${n} — carried from ${from.id} with it (same email); waiting for Pateikti` });
  orderStore.setState(from.id, 'cancelled', { actor: 'intake', detail: `taken to ${day} (${tracked.id}) — its PRK draft ${n} goes with it` });
  if (!orderStore.isFuture(tracked.id)) require('../core/doneTracker').markDone(tracked.plate);
  console.log(`Load day: ${tracked.plate} — draft ${n} carried from ${from.id} to ${tracked.id}; no second PRK`);
  Object.assign(tracked, orderStore.getOrder(tracked.id));
  return n;
}

// AI email extraction is the active path; set AI_EXTRACT=false to fall back to the (paused)
// deterministic regex algorithm.
const AI_EXTRACT = process.env.AI_EXTRACT !== 'false';

// Deterministic fallback, normalized to the same shape aiExtract returns.
function extractOrdersDeterministic(emails) {
  return emails.map(email => {
    const ex = extractAll(email.body, email.subject);
    let pairs = [];
    if (ex.plates.length === 2) {
      pairs = [{ plates: ex.plates, driver: ex.driver_name }];
    } else if (ex.plates.length > 2 && ex.plates.length % 2 === 0) {
      pairs = extractPlatePairs(email.body);
      if (!pairs.length) {
        for (let i = 0; i < ex.plates.length; i += 2)
          pairs.push({ plates: [ex.plates[i], ex.plates[i + 1]], driver: '' });
      }
    }
    const orders = pairs.map(p => ({
      plates: p.plates, driver: p.driver || '', cargo: ex.cargo,
      weight: ex.is_bulk ? '' : ex.weight, bulk: ex.is_bulk,
    }));
    return { relevant: orders.length > 0, orders };
  });
}
const { appendOrderRow, removeNotCheckRows, refreshCargo, updateOrderCargo, updateOrderFields, todayOrderPlates } = require('../core/ordersExcel');
const { classifySender, addToCheck, isConfirmed } = require('../core/senders');
const { markDone, isDone, normalizePlate } = require('../core/doneTracker');
const orderStore = require('../core/orderStore');
const releaseBook = require('../core/releaseBook');
const { ensureOrder } = orderStore;
const { saveEmailData, getEmailData } = require('../core/emailCache');
const fs   = require('fs');
const path = require('path');
const { todayString } = require('../core/dateManager');

// ── S64 (owner, 2026-11-16): a truck goes on the list of the day written next to its plates ──
// Baltic Fert wrote "MFJ895/LM849 Maksim Kyryliuk    11.16" on Friday the 13th — a Monday truck.
// Filed as a Friday truck, its draft went with Monday's cleanup and Monday's list never had it.
// Fixed rules on the email's own text, no model.

// The email's new part: up to the earlier email quoted under it (Outlook's "From: … Sent: …"
// block, "-----Original Message-----", "> " lines, "… wrote:").
function newPart(body) {
  const lines = stripHtml(body || '').split(/\r?\n/);
  const head = /^\s*[*_]*\s*(From|Nuo|Siuntėjas|Von)\s*[*_]*\s*:/i;
  const sent = /^\s*[*_]*\s*(Sent|Išsiųsta|Date|Data|Gesendet)\s*[*_]*\s*:/i;
  const cut = lines.findIndex((l, i) => /^\s*>/.test(l) || /(wrote|rašė):\s*$/i.test(l) || /^\s*-{2,}\s*(Original|Forwarded)/i.test(l)
    || (head.test(l) && lines.slice(i + 1, i + 4).some(x => sent.test(x))));
  return (cut >= 0 ? lines.slice(0, cut) : lines).join('\n');
}
const squash = s => String(s || '').replace(/[^\p{L}\d]/gu, '').toUpperCase();
const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// The day that ends the truck's own line — "11.16" (month.day; day.month is tried too) or a full
// date — when it is after today and at most 10 days ahead. Anything else → null: the truck is
// for today, as before. Two different days that both fit → not sure, null.
//
// 2026-11-27 (owner: "DBG222 is for Monday, not today"), two more places a day is written:
//   - a loading table, flattened to one cell per line: the plates, then a few lines later the
//     "Loading date" cell alone on its line (UHB's "Release 296792 DAP 2026-11-30");
//   - the subject: one date in it ("Release 296792   DAP  2026-11-30");
//   - a weekday next to a loading word in the email's own text ("Pirmadienį krausis:" above the
//     plates — Agrokoncernas, BAU52524 and WGM8627V), as "rytoj" below.
// Today's date counts too: an email that names today and a later day is not sure → today.
function datesAt(t, now, { whole = false } = {}) {
  const end = whole ? '^\\s*' : '';
  const iso = t.match(new RegExp(`${end}(?<!\\d)(20\\d\\d)[.\\-/](\\d{1,2})[.\\-/](\\d{1,2})\\.?\\s*$`));
  const lt  = !iso && t.match(new RegExp(`${end}(?<![\\d.,:])(\\d{1,2})\\.(\\d{1,2})\\.(20\\d\\d)\\.?\\s*$`));
  const short = !iso && !lt && t.match(new RegExp(`${end}(?<![\\d.,:])(\\d{1,2})\\.(\\d{1,2})\\.?\\s*$`));
  const tries = iso ? [[+iso[1], +iso[2], +iso[3]]] : lt ? [[+lt[3], +lt[2], +lt[1]]]
    : short ? [[0, +short[1], +short[2]], [0, +short[2], +short[1]]] : [];
  const out = [];
  for (const [y, m, d] of tries) {
    for (const year of y ? [y] : [now.getFullYear(), now.getFullYear() + 1]) {
      const dt = new Date(year, m - 1, d);
      if (dt.getMonth() !== m - 1 || dt.getDate() !== d) continue;
      out.push(ymd(dt));
    }
  }
  return out;
}
// Lithuanian / English weekday stems → getDay() number.
const WEEKDAYS = [
  [/(?<!\p{L})(pirmadien\p{L}*|monday)(?!\p{L})/iu, 1], [/(?<!\p{L})(antradien\p{L}*|tuesday)(?!\p{L})/iu, 2],
  [/(?<!\p{L})(trečiadien\p{L}*|treciadien\p{L}*|wednesday)(?!\p{L})/iu, 3], [/(?<!\p{L})(ketvirtadien\p{L}*|thursday)(?!\p{L})/iu, 4],
  [/(?<!\p{L})(penktadien\p{L}*|friday)(?!\p{L})/iu, 5], [/(?<!\p{L})(šeštadien\p{L}*|sestadien\p{L}*|saturday)(?!\p{L})/iu, 6],
  [/(?<!\p{L})(sekmadien\p{L}*|sunday)(?!\p{L})/iu, 0],
];
// A loading word on the same line — a weekday alone ("we sent it on Monday") never moves a truck.
const LOADING = /kraus|krauna|pakrau|pakrov|atvyk|atvažiuo|atvaziuo|\bload|arriv/i;
function loadDay(plates, email, now = new Date()) {
  const today = ymd(now);
  const last = new Date(now); last.setDate(last.getDate() + 10);
  const days = new Set();
  const keep = list => { for (const d of list) if (d >= today && d <= ymd(last)) days.add(d); };
  const lines = newPart(email.body).split('\n').map(l => l.trim());
  const isPlateLine = l => { const sq = squash(l); return !!sq && plates.some(p => sq.includes(squash(p))); };
  const platePair = /^[A-Z0-9 ]{4,10}\s*\/{1,2}\s*[A-Z0-9 ]{3,10}$/i;   // the next row's "ABC123/XY456"
  lines.forEach((line, i) => {
    if (!isPlateLine(line)) return;
    keep(datesAt(line, now));                          // "MFJ895/LM849 Maksim Kyryliuk    11.16"
    // The table row's date cell: a lone date within the next 4 lines, before another truck's plates.
    for (const next of lines.slice(i + 1, i + 5)) {
      if (platePair.test(next)) break;
      const d = datesAt(next, now, { whole: true });
      if (d.length) { keep(d); break; }
    }
  });
  if (!days.size) keep(datesAt(String(email.subject || '').trim(), now));   // "… DAP  2026-11-30"
  // A loading line with a date, a time allowed after it, anywhere in the email's own text (owner,
  // 2026-11-30, MA3908//A396H: Linas Agro's "Numatomas transporto atvykimo laikas pakrovai:
  // 2026-12-01 09:00" sits above the plates, so the truck went on today's list). Decided by the
  // owner knowing that 3 of that day's 6 such trucks came a day early: those go "To today" by hand.
  if (!days.size) {
    for (const l of `${email.subject || ''}\n${newPart(email.body)}`.split('\n')) {
      if (LOADING.test(l)) keep(datesAt(l.trim().replace(/\s+\d{1,2}:\d{2}(?::\d{2})?$/, ''), now));
    }
  }
  if (days.size) {
    const later = [...days];
    return later.length === 1 && later[0] > today ? later[0] : null;
  }
  // A weekday next to a loading word in the email's own text: its next date after today.
  const ownText = `${email.subject || ''}\n${newPart(email.body)}`;
  const named = new Set();
  for (const l of ownText.split('\n')) {
    if (!LOADING.test(l)) continue;
    for (const [re, wd] of WEEKDAYS) if (re.test(l)) named.add(wd);
  }
  if (named.size === 1) {
    const wd = [...named][0];
    if (wd === now.getDay()) return null;              // "Monday" on a Monday: today
    const t = new Date(now);
    do t.setDate(t.getDate() + 1); while (t.getDay() !== wd);
    return ymd(t);
  }
  if (named.size > 1) return null;
  // No date on the truck's line: the word "tomorrow" in the email's own text (owner, 2026-11-24,
  // KTU519//FD377: "KRAUSIS RYTOJ" sent at 15:23 was put on today and matched this morning's PRK).
  // Not "ne rytoj" / "not tomorrow"; quoted earlier emails are cut off by newPart.
  const own = `${email.subject || ''}\n${newPart(email.body)}`;
  const word = /(?<!\p{L})(?:(ne|not)\s+)?(rytoj|rytojaus|tomorrow|завтра)(?!\p{L})/giu;
  let m, tomorrow = false;
  while ((m = word.exec(own))) { if (m[1]) return null; tomorrow = true; }
  if (tomorrow) { const t = new Date(now); t.setDate(t.getDate() + 1); return ymd(t); }
  return null;
}

// Trucks waiting for their day: [{ date, plate, order, email, heldAt }]. On that day the mail
// check takes them through the normal intake, as if their email had just arrived.
const HELD_FILE = path.resolve(__dirname, '../../data/scheduled_trucks.json');
function loadHeld() { try { return JSON.parse(fs.readFileSync(HELD_FILE, 'utf8')); } catch { return []; } }
function saveHeld(list) { fs.writeFileSync(HELD_FILE, JSON.stringify(list, null, 1)); }
const domainOf = from => (String(from || '').match(/<([^>]+)>/) || [, from || ''])[1].trim().toLowerCase().split('@')[1] || '';

// Puts a truck on the waiting list; returns what happened, for the log. A truck already waiting
// keeps its place (the sender may move its day). A truck from an earlier email of the same
// company, for the same day, sharing a plate with this one, is the same truck changed — as S59.
function holdTruck(day, order, email) {
  const held = loadHeld();
  const plate = order.plates.join('//');
  const mine = order.plates.map(squash);
  const same = held.find(h => squash(h.plate) === squash(plate));
  if (same) {
    if (same.date === day) return `${plate} already waits for ${day}`;
    const was = same.date;
    same.date = day;
    saveHeld(held);
    return `${plate} moved from ${was} to ${day}`;
  }
  const keep = { id: email.id, from: email.from, subject: email.subject, date: email.date, body: email.body,
    attachments: email.attachments || [], attachmentText: email.attachmentText || '' };
  const near = held.filter(h => h.date === day && h.email.id !== email.id && domainOf(h.email.from) === domainOf(email.from)
    && h.order.plates.some(p => mine.includes(squash(p))));
  if (near.length === 1) {
    const was = near[0].plate;
    const filled = Object.fromEntries(Object.entries(order).filter(([, v]) => v !== '' && v != null));
    Object.assign(near[0], { plate, order: { ...near[0].order, ...filled }, email: keep, changedFrom: was });
    saveHeld(held);
    return `${was} changed to ${plate}, waits for ${day}`;
  }
  held.push({ date: day, plate, order, email: keep, heldAt: new Date().toISOString() });
  saveHeld(held);
  return `${plate} waits for ${day}`;
}

// Order emails from a confirmed sender that were not read as an order although they name a plate
// we do not have (2026-11-16: Baltic Fert's "one truck's data changed" email, read as "not a truck
// order", was only a line in the server log). Shown on the dashboard until the plate is known or
// the day ends; kept in memory only.
let unread = { day: '', list: [] };
function knownPlates() {
  const all = orderStore.workDays().flatMap(d => orderStore.listOrders(d))
    .flatMap(o => [...String(o.plate || '').split(/\/+/), ...(o.previousPlates || [])])
    .concat(loadHeld().flatMap(h => h.order.plates));
  return all.map(squash).filter(Boolean);
}
function noteUnread(email) {
  const known = knownPlates().join('|');
  const plates = extractPlates(`${email.subject || ''}\n${newPart(email.body)}\n${email.attachmentText || ''}`).filter(p => !known.includes(squash(p)));
  if (!plates.length) return;
  if (unread.day !== todayString()) unread = { day: todayString(), list: [] };
  if (!unread.list.some(u => u.id === email.id)) unread.list.push({ id: email.id, subject: email.subject, from: senderOf(email.from), plates: plates.slice(0, 6) });
}
function unreadNow() {
  if (unread.day !== todayString()) return [];
  const known = knownPlates().join('|');
  return unread.list.filter(u => u.plates.some(p => !known.includes(squash(p))));
}

// A swapped truck (owner, 2026-11-11): Linas Agro sent važtaraštis LAV00110184 for NGZ189//ZG485,
// then an *updated* LAV00110184 for LTK202//TK202 — same load, the truck changed — and both became
// trucks. The document number is the start of the file name ("LAV00110184PackSlip_60182.pdf").
// The same number from the same sender naming another, newer truck cancels the older one —
// unless the older truck's PRK is already submitted (a live customs document: a person decides).
const waybillNumbers = atts => [...new Set((atts || [])
  .map(a => (String(a.filename || '').match(/^([A-Z]{2,4}\d{6,})PackSlip/i) || [])[1])
  .filter(Boolean).map(s => s.toUpperCase()))];
const senderOf = from => (String(from || '').match(/<([^>]+)>/) || [, from || ''])[1].trim().toLowerCase();
// A cancelled važtaraštis (owner, 2026-11-12: JCV034//OG708). Linas Agro's system sends
// "Atšauktas (-i) krovinio gabenimo važtaraštis (-čiai)" with the document number (LAV…, in the
// attachment name and the text) and the plates ("…valstybinis numeris: JCV034",
// "Priekabos/puspriekabės valstybinis numeris: OG708"). A fixed rule, no AI: the open truck from
// the same sender with that važtaraštis — or, without a cached one, those plates — is cancelled.
// A truck whose PRK is already submitted only gets a note: annulling it (Anuliuoti) is a person's.
const isCancelledWaybill = email => /^\s*Atšauktas\s*\(-i\)\s*krovinio gabenimo važtaraštis/i.test(email.subject || '');
function cancelForWaybill(email) {
  const text = `${email.body || ''}`;
  const numbers = [...new Set([...waybillNumbers(email.attachments), ...(text.match(/\bLAV\d{6,}\b/gi) || []).map(s => s.toUpperCase())])];
  const tractor = (text.match(/Transporto\s+priemon\S*\s+valstybinis\s+numeris:\s*([A-Z0-9]{4,10})/i) || [])[1] || '';
  const trailer = (text.match(/puspriekab\S*\s+valstybinis\s+numeris:\s*([A-Z0-9]{4,10})/i) || [])[1] || '';
  const plateKey = orderStore.normalizePlate(`${tractor}${trailer}`);
  const done = [];
  for (const day of orderStore.workDays()) {   // today, yesterday and later days (S64c)
    for (const o of orderStore.listOrders(day)) {
      if (orderStore.CLOSED_STATES.includes(o.state) || senderOf(o.email?.from) !== senderOf(email.from)) continue;
      const cachedNumbers = waybillNumbers((getEmailData(o.plate, day) || {}).attachments);
      const byNumber = cachedNumbers.some(n => numbers.includes(n));
      const byPlate = !cachedNumbers.length && plateKey && o.plateNorm === plateKey;
      if (!byNumber && !byPlate) continue;
      const why = `važtaraštis ${numbers.join(', ') || '(no number)'} cancelled by the sender ("${email.subject}")`;
      const prk = o.docs?.PRK;
      if (prk?.number && !/ruošiamas/i.test(prk.status || '')) {
        orderStore.setState(o.id, o.state, { actor: 'intake', detail: `${why} — its PRK ${prk.number} is already submitted: a person decides (Anuliuoti)` });
        console.warn(`Cancelled važtaraštis: ${o.plate} has submitted PRK ${prk.number} — left for the operator`);
        done.push(`${o.plate}: PRK already submitted — check it`);
        continue;
      }
      orderStore.setState(o.id, 'cancelled', { actor: 'intake', detail: `${why}${prk?.number ? ` — its draft ${prk.number} goes with the draft cleanup` : ''}` });
      console.log(`Cancelled važtaraštis: ${o.plate} cancelled (${numbers.join(', ')})`);
      done.push(`${o.plate}: cancelled`);
    }
  }
  if (!done.length) console.log(`Cancelled važtaraštis ${numbers.join(', ')} (${tractor}/${trailer}): no open truck of ours — nothing to cancel`);
  return done;
}

// An order withdrawn in a reply (owner, 2026-11-12): Baltic Agro sent HDM755//NJ615 ("TSP 46 po
// 600 kg") and six minutes later replied "Atsiprašau, laiškas ne jums" — the AI read the reply's
// quoted original and counted it a duplicate. Until the AI reads intent (ROADMAP S33 step 3), a
// fixed rule: a reply ("RE:" / "ATS:") from the same, confirmed sender in the same thread (same
// subject once the prefixes go), whose OWN text — not the quoted email — withdraws the order,
// cancels that thread's open trucks; a submitted PRK only gets a note.
// Disclaimer words ("gavote žinutę per klaidą", "received in error") are deliberately not here:
// a 30-day scan matched them in 32 of 239 replies (2026-11-12).
const WITHDRAWN = /(lai[šs]kas\s+(buvo\s+)?ne\s+jums|ne\s+jums\s+skirt|klaidingai\s+i[šs]si|at[šs]auki|at[šs]aukt|nebereik|nebeatvyks|nebeva[žz]iuos|not\s+for\s+you|sent\s+by\s+mistake|please\s+(ignore|disregard)|\bcancel(led)?\b)/i;
// The prefix may carry a dot: Lithuanian Outlook writes "Ats.:" / "Pers.:".
const isReply = subject => /^\s*(re|ats|aw|sv)\.?\s*:/i.test(subject || '');
const threadOf = s => String(s || '').replace(/^(\s*(re|fw|fwd|aw|sv|ats|pers)\.?\s*:|\s*[:\-–—]+)+/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
// The reply's own words: up to the sign-off, a disclaimer or the quoted email, whichever comes first.
function ownText(body) {
  const lines = String(body || '').split(/\r?\n/);
  const end = /^\s*[*_]*\s*(From|Nuo|Sent|Išsiųsta|Siuntėjas|Kam|To)\s*[*_]*\s*:|^\s*-{2,}\s*(Original|Forwarded)|^\s*>|^\s*On .+ wrote:|^\s*(Pagarbiai|Su pagarba|Best regards|Kind regards|Regards|Ačiū|Dėkojame|Dėkui)\b|konfidencial|confidential|CAUTION|ATSARGIAI|Perspėjimas|Informuojame, kad/i;
  const cut = lines.findIndex(l => end.test(l));
  return (cut >= 0 ? lines.slice(0, cut) : lines).join('\n').slice(0, 800);
}
const isWithdrawal = email => isReply(email.subject) && WITHDRAWN.test(ownText(email.body));
function cancelWithdrawn(email) {
  const thread = threadOf(email.subject);
  const done = [];
  for (const day of orderStore.workDays()) {   // today, yesterday and later days (S64c)
    for (const o of orderStore.listOrders(day)) {
      if (orderStore.CLOSED_STATES.includes(o.state) || senderOf(o.email?.from) !== senderOf(email.from)) continue;
      if (threadOf(o.email?.subject) !== thread) continue;
      const why = `withdrawn by the sender in a reply ("${ownText(email.body).replace(/\s+/g, ' ').trim().slice(0, 80)}")`;
      const prk = o.docs?.PRK;
      if (prk?.number && !/ruošiamas/i.test(prk.status || '')) {
        orderStore.setState(o.id, o.state, { actor: 'intake', detail: `${why} — its PRK ${prk.number} is already submitted: a person decides (Anuliuoti)` });
        done.push(`${o.plate}: PRK already submitted — check it`);
        continue;
      }
      orderStore.setState(o.id, 'cancelled', { actor: 'intake', detail: `${why}${prk?.number ? ` — its draft ${prk.number} goes with the draft cleanup` : ''}` });
      console.log(`Withdrawn order: ${o.plate} cancelled ("${email.subject}")`);
      done.push(`${o.plate}: cancelled`);
    }
  }
  if (!done.length) console.log(`Withdrawal reply "${email.subject}" from ${senderOf(email.from)}: no open truck in that thread`);
  return done;
}

function replaceSwappedTrucks(tracked, email) {
  const numbers = waybillNumbers(email.attachments);
  if (!tracked || !numbers.length) return;
  for (const day of orderStore.workDays()) {   // today, yesterday and later days (S64c)
    for (const o of orderStore.listOrders(day)) {
      if (o.id === tracked.id || o.plateNorm === tracked.plateNorm || orderStore.CLOSED_STATES.includes(o.state)) continue;
      if ((o.createdAt || '') >= (tracked.createdAt || '')) continue;   // only an older truck is replaced
      if (senderOf(o.email?.from) !== senderOf(email.from)) continue;
      const shared = waybillNumbers((getEmailData(o.plate, day) || {}).attachments).find(n => numbers.includes(n));
      if (!shared) continue;
      const prk = o.docs?.PRK;
      if (prk?.number && !/ruošiamas/i.test(prk.status || '')) {
        orderStore.setState(o.id, o.state, { actor: 'intake', detail: `važtaraštis ${shared} was updated for ${tracked.plate} — this truck may be replaced; its PRK ${prk.number} is already submitted, so check it and cancel by hand` });
        console.warn(`Truck swap: ${o.plate} → ${tracked.plate} on ${shared}, but ${prk.number} is submitted — left for the operator`);
        continue;
      }
      orderStore.setState(o.id, 'cancelled', { actor: 'intake', detail: `replaced by ${tracked.plate} on the updated važtaraštis ${shared}${prk?.number ? ` — its draft ${prk.number} goes with the draft cleanup` : ''}` });
      console.log(`Truck swap: ${o.plate} cancelled — ${tracked.plate} replaces it on važtaraštis ${shared}`);
    }
  }
}
const { syncCargo }        = require('../core/syncCargo');

const { TERMINAL_EMAILS } = require('../core/terminals');

const PRK_TERMINAL_SENDER = 'terminal@bpa.lt';

// terminal@bpa.lt only ever sends confirmations, never new orders (see CLAUDE.md). An email
// from them addressed to either terminal dispatch address counts as confirmation the truck
// was handed off — a PDF attachment is not required.
const TERMINAL_DISPATCH_ADDRESSES = new Set(Object.values(TERMINAL_EMAILS));

function addressedToDispatch(toHeader) {
  const found = (toHeader || '').match(/[\w.+-]+@[\w-]+\.[\w.-]+/g) || [];
  return found.some(a => TERMINAL_DISPATCH_ADDRESSES.has(a.toLowerCase()));
}

// terminal@bpa.lt's gate-pass subjects are "Birios trąšos <grade> - <plate>" — the source order
// email (Transwina etc.) only ever says generic "MOP", never the g/s grade. This is the one
// place that grade becomes known.
function extractCargoGrade(subject) {
  const m = String(subject || '').match(/trąšos\s+([A-Za-zĄ-Ž0-9()]+)\s*-/i);
  return m ? m[1].trim() : '';
}

// MOP potash always ships bulk here regardless of wording (see CLAUDE.md BULK detection rule) —
// correct a generic "MOP" placeholder to the specific gMOP/sMOP grade once terminal reveals it.
function correctMopGrade(tracked, subject) {
  const grade = extractCargoGrade(subject);
  if (!grade || !/mop/i.test(grade)) return;

  // Cargo already names this grade (e.g. "sMOP 60K (miltinis)") — it's more detailed than the
  // terminal subject, don't clobber it. Just make sure bulk is set.
  if (tracked.cargo && new RegExp(grade, 'i').test(tracked.cargo)) {
    if (!tracked.bulk) {
      orderStore.updateOrderFields(tracked.id, { bulk: true });
      updateOrderFields(tracked.plate, { bulk: true });
    }
    return;
  }

  // Bare/generic cargo (e.g. plain "MOP", or empty) — safe to replace with the specific grade.
  orderStore.updateOrderFields(tracked.id, { cargo: grade, bulk: true });
  updateOrderFields(tracked.plate, { cargo: grade, bulk: true });
  console.log(`PRK confirmed by ${PRK_TERMINAL_SENDER}: ${tracked.plate} cargo corrected "${tracked.cargo}" → "${grade}"`);
}

// Scans today's terminal confirmation emails (from terminal@bpa.lt, addressed to terminal
// dispatch) and marks any today's-order plate found in the subject/body as done — except a
// BULK order, where this email is only the gate-pass request (weight/PRK still to follow).
async function markConfirmedPlatesDone() {
  // S64c: a truck of a later day whose dispatch email we sent already is closed by the terminal's
  // copy like today's — only by a copy sent after our email went (another trip's never closes it).
  const laterSent = orderStore.listFuture().filter(o => o.dispatchSent?.at && !o.bulk && ['drafted', 'submitted'].includes(o.state));
  const orderPlates = [...todayOrderPlates(), ...laterSent.map(o => o.plate)];
  if (!orderPlates.length) return 0;

  // normalized plate part -> full order plate string ("MTV610//EP012")
  const partToOrder = new Map();
  for (const full of orderPlates) {
    for (const part of full.split('//')) {
      const n = normalizePlate(part);
      if (n) partToOrder.set(n, full);
    }
  }

  const emails = await fetchEmailsMatching(`from:${PRK_TERMINAL_SENDER}`);
  const marked = new Set();

  for (const email of emails) {
    if (!addressedToDispatch(email.to)) continue;
    const plates = extractPlates(stripHtml(`${email.subject}\n${email.body}`));
    for (const p of plates) {
      const full = partToOrder.get(normalizePlate(p));
      if (!full) continue;

      // Correct MOP grade/bulk on every non-cancelled order for this plate today, not just the
      // still-open one — a plate may already be closed (done) by the time terminal's subject
      // reveals the specific grade.
      for (const o of orderStore.findByPlate(full)) {
        if (o.state !== 'cancelled') correctMopGrade(o, email.subject);
      }

      let tracked = orderStore.activeOrderForPlate(full);
      if (tracked) tracked = orderStore.getOrder(tracked.id); // re-fetch after correction above
      if (!tracked) {
        const later = laterSent.find(o => o.plateNorm === normalizePlate(full));
        if (later && email.date && new Date(email.date) >= new Date(later.dispatchSent.at)) {
          orderStore.setState(later.id, 'done', { actor: 'terminal', detail: 'PRK confirmed by terminal@bpa.lt' });
          marked.add(full);
          console.log(`PRK confirmed by ${PRK_TERMINAL_SENDER}: marked ${full} (${later.id}, for ${orderStore.dateOf(later.id)}) done`);
        }
        if (later) continue;   // a plate only a later day's truck has: nothing of today's to mark
      }
      // An email sent before this order existed is about an earlier trip of the plate (owner,
      // 2026-11-24: KTU519//FD377's 08:15 email closed its second trip of 15:23, and the KIPIS
      // sync then deleted that trip's new draft 261124-006218-PRK).
      // Compared with the truck's order email ("24.11 15:23", local time), not when PortSystem made
      // the record: a colleague may file and send before the intake runs.
      const rec = String(tracked?.email?.received || '').match(/^(\d{1,2})\.(\d{1,2})\s+(\d{1,2}):(\d{2})/);
      const orderedAt = rec ? new Date(new Date().getFullYear(), +rec[2] - 1, +rec[1], +rec[3], +rec[4]) : null;
      if (orderedAt && orderedAt > Date.now() + 86400000) orderedAt.setFullYear(orderedAt.getFullYear() - 1);   // a December email in January
      if (tracked && email.date && orderedAt && new Date(email.date) < orderedAt) continue;

      if (tracked && tracked.bulk) {
        // Forward only (owner, 2026-11-12): the terminal's copy of the loading order is read again
        // on every check, and it pulled NCS165//UY124 back from to_print six times in 8 minutes
        // (the KIPIS check moved it on again each time, each flip starting another KIPIS round). A
        // truck past the loading order — weight entered, PRK made, printing — is left alone.
        if (!['received', 'ready'].includes(tracked.state) || tracked.loadedKg || tracked.docs?.PRK?.number) continue;
        orderStore.setState(tracked.id, 'gate_pass_ordered', { actor: 'terminal', detail: 'PRK request sent to KKT dispatch (bulk — gate pass, not final)' });
        marked.add(full);
        console.log(`PRK confirmed by ${PRK_TERMINAL_SENDER}: ${full} gate pass ordered (bulk)`);
        continue;
      }

      // A saved draft is already in the done list (it blocks a second RUN PRK) but its order is
      // still open, `drafted` or `submitted` — the dispatch email is what closes it (A11, A18).
      if (!isDone(full) || tracked?.state === 'drafted' || tracked?.state === 'submitted') {
        markDone(full);
        if (tracked) orderStore.setState(tracked.id, 'done', { actor: 'terminal', detail: 'PRK confirmed by terminal@bpa.lt' });
        marked.add(full);
        console.log(`PRK confirmed by ${PRK_TERMINAL_SENDER}: marked ${full} done`);
      }
    }
  }
  return marked.size;
}

// GET /gmail/status — actually connects (IMAP has no OAuth session to just check the presence
// of; either the configured credentials work right now or they don't).
router.get('/status', async (req, res) => {
  if (!isAuthorized()) return res.json({ authorized: false });
  res.json({ authorized: await checkConnection() });
});

// Core of GET /gmail/emails, factored out so the auto-poll timer below can call the exact
// same logic without going through HTTP. Returns { emails, summary } or throws (AUTH_REQUIRED
// on an expired token, same as before).
async function pollAndProcessEmails({ max, query }) {
    // The stock reports are the list the office rechecks daily — refresh the cargo list from them
    // on every RECHECK so cargo names and vessels never go stale (operator, 2026-11-09).
    try {
      const sync = await syncCargo();
      if (sync.synced || sync.updated) console.log(`Cargo list from stock: ${sync.synced} added, ${sync.updated} vessel(s) updated`);
      for (const e of sync.errors) console.warn('Cargo list from stock:', e);
    } catch (err) {
      console.warn('Cargo list refresh failed:', err.message);
    }
    await removeNotCheckRows();
    // Our evening CMR batch emails ("RE: Release 273870") date the HELM stock lines (cmrBatches.js).
    // Not awaited: it reads its own window of days and never holds up the truck orders.
    require('../core/cmrBatches').scan();
    const emails = await fetchRecentEmails(max, query);

    // 1) Sender filter — notcheck ignored, unknown flagged. Collect the rest for extraction.
    const results = [];
    const kept    = []; // { email, ri }

    for (const email of emails) {
      // A seller's release announcement ("Release 293226" from @helmag.com) goes into our release
      // book (releaseBook.js) — it is not a truck order.
      const release = releaseBook.fromEmail(email);
      if (release) {
        results.push({ id: email.id, subject: email.subject, from: email.from, date: email.date, body: '', plates: [], driver: '', cargo: '',
          status: 'ignored', skipReason: `Release ${release.nr} recorded (${release.buyer}, ${release.product}, ${release.quantityKg / 1000} t)` });
        continue;
      }
      // S67: the terminal never orders a truck — its mail is replies to our dispatch emails
      // ("Pakrauta", a question about the quantity). Read as orders, KKT's "RE: … JUT146/PS119 …
      // Pakrauta" replies of 2026-11-19 evening made three new trucks of trucks already loaded.
      if (/@terminalas\.lt$/i.test(senderOf(email.from))) {
        results.push({ id: email.id, subject: email.subject, from: email.from, date: email.date, body: '', plates: [], driver: '', cargo: '',
          status: 'ignored', skipReason: 'From the terminal — a reply to a dispatch email, not a truck order' });
        continue;
      }
      const senderStatus = await classifySender(email.from);
      if (senderStatus === 'notcheck') {
        results.push({ id: email.id, subject: email.subject, from: email.from,
          date: email.date, body: '', plates: [], driver: '', cargo: '',
          status: 'ignored', skipReason: 'Sender in Not Check list' });
        continue;
      }
      if (senderStatus === 'unknown') {
        await addToCheck(email.from, true); // red highlight — unreviewed
        console.log(`Unknown sender flagged for review: ${email.from}`);
      }
      // A cancelled važtaraštis is handled by a fixed rule, not read as an order. Only a confirmed
      // sender's cancellation counts (senders are spoofable).
      if (isCancelledWaybill(email) && isConfirmed(email.from)) {
        const done = cancelForWaybill(email);
        results.push({ id: email.id, subject: email.subject, from: email.from, date: email.date, body: '', plates: [], driver: '', cargo: '',
          status: 'ignored', skipReason: `Cancelled važtaraštis — ${done.join('; ') || 'no open truck to cancel'}` });
        continue;
      }
      // A reply withdrawing the order ("laiškas ne jums", "please ignore", …). It leaves the normal
      // reading only when it actually withdrew a truck of ours — anything else is read as before.
      if (isWithdrawal(email) && isConfirmed(email.from)) {
        const done = cancelWithdrawn(email);
        if (done.length) {
          results.push({ id: email.id, subject: email.subject, from: email.from, date: email.date, body: '', plates: [], driver: '', cargo: '',
            status: 'ignored', skipReason: `Order withdrawn in a reply — ${done.join('; ')}` });
          continue;
        }
      }
      const ri = results.push({ id: email.id, subject: email.subject, from: email.from,
        date: email.date, body: email.body, plates: [], driver: '', cargo: '',
        status: 'no_plates', skipReason: '' }) - 1;
      kept.push({ email, ri });
    }

    // 2) Pull text out of PDF attachments (waybills etc.) — often the only place cargo/weight
    // actually lives when the body is just a signature block. Best-effort: a parse failure on
    // one attachment must not block the rest of the batch.
    await Promise.all(kept.map(async ({ email }) => {
      const atts = email.attachments || [];
      if (!atts.length) return;
      const texts = [];
      for (const att of atts) {
        try {
          const text = await fetchAttachmentText(email.id, att.attachmentId, att.filename);
          // The same document attached more than once counts once (owner, 2026-11-20: EZV710//DJ700's
          // email had Važtaraštis-89.pdf three times, byte for byte — summed to 75 600 kg).
          if (text.trim() && !texts.includes(text.trim())) texts.push(text.trim());
          else if (text.trim()) console.log(`Attachment ${att.filename} on "${email.subject}" is a copy of one already read — counted once`);
        } catch (err) {
          console.error(`PDF parse failed for ${att.filename}:`, err.message);
        }
      }
      if (texts.length) email.attachmentText = texts.join('\n\n---\n\n');
      email.attachmentTexts = texts;
    }));

    // 3) Extract orders — AI batches (default) or the paused deterministic algorithm.
    const keptEmails  = kept.map(k => k.email);
    let plateChanges  = 0;   // S59: trucks whose plates a reply corrected
    // The emails were marked as seen when fetched. If the extraction cannot run at all (OpenAI
    // unreachable), hand them back — otherwise an unattended check would lose them for good.
    let extractions;
    try {
      extractions = AI_EXTRACT
        ? await extractOrders(keptEmails)
        : extractOrdersDeterministic(keptEmails);
    } catch (err) {
      unmarkSeen(emails.map(e => e.id));
      console.error(`Mail check: extraction failed, ${emails.length} email(s) left for the next check — ${err.message}`);
      throw err;
    }

    // S59: a truck read with only its tractor, while its own email writes the trailer right after
    // it — Baltic Agro's "NHS949 PO559 Oleksandr Salan …" (2026-11-12) became "NHS949". The word
    // after the plate is added when it has the shape of a plate (letters and digits, at most 5
    // digits — not a name, an ID or a phone number).
    const PLATE_WORD = /^(?=.*\p{L})(?=.*\d)[\p{L}\d-]{4,10}$/u;
    keptEmails.forEach((email, k) => {
      const ext = extractions[k];
      if (!ext?.relevant) return;
      const text = `${email.subject || ''}\n${stripHtml(email.body || '')}\n${email.attachmentText || ''}`;
      for (const o of ext.orders) {
        if (o.plates.length !== 1) continue;
        const p = o.plates[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const m = text.match(new RegExp(`(?<![\\p{L}\\d])${p}[ \\t]*[/\\\\]{0,2}[ \\t]*([\\p{L}\\d-]{4,10})(?![\\p{L}\\d])`, 'iu'));
        const next = m && m[1].toUpperCase();
        if (!next || !PLATE_WORD.test(next) || (next.match(/\d/g) || []).length > 5 || next === o.plates[0]) continue;
        console.log(`Plates: ${o.plates[0]} in "${email.subject}" is followed by ${next} — trailer added`);
        o.plates.push(next);
      }
    });

    // S56: a truck must be in its own email. In a batch the model sometimes files a truck under
    // the next email (2026-11-12, checked: Linas Agro's JCV034/OG708 came back under Baltic Agro's
    // email, with Linas Agro's unloading place, and Baltic Agro's NHS949 was lost; each read alone
    // was right). A plate not found in the email's subject / text / attachments is dropped there;
    // the email left without trucks is then read alone by the second look below.
    const squashPlate = s => String(s || '').replace(/[^\p{L}\d]/gu, '').toUpperCase();
    keptEmails.forEach((email, k) => {
      const ext = extractions[k];
      if (!ext?.relevant || !ext.orders.length) return;
      const hay = squashPlate(`${email.subject || ''}\n${stripHtml(email.body || '')}\n${email.attachmentText || ''}`);
      const kept = ext.orders.filter(o => o.plates.some(p => hay.includes(squashPlate(p))));
      if (kept.length === ext.orders.length) return;
      for (const o of ext.orders.filter(x => !kept.includes(x))) console.warn(`Extraction: ${o.plates.join('/')} is not in "${email.subject}" — dropped there (read into the wrong email)`);
      ext.orders = kept;
    });

    // S64: a reply that names trucks of its own does not order the trucks of the emails quoted
    // under it again. Baltic Fert's reply of 2026-11-13 (two trucks for the 16th) re-created the
    // four trucks of 11.12 and 11.13 from its quoted history. A truck found only in the quoted
    // part is dropped when the email's own part (subject, new text, attachments) names another.
    keptEmails.forEach((email, k) => {
      const ext = extractions[k];
      if (!ext?.relevant || ext.orders.length < 2) return;
      const own = squash(`${email.subject || ''}\n${newPart(email.body)}\n${email.attachmentText || ''}`);
      const mine = ext.orders.filter(o => o.plates.some(p => own.includes(squash(p))));
      if (!mine.length || mine.length === ext.orders.length) return;
      console.log(`Quoted history: "${email.subject}" — ${ext.orders.filter(o => !mine.includes(o)).map(o => o.plates.join('/')).join(', ')} only in the quoted earlier email, not ordered again`);
      ext.orders = mine;
    });

    // A second look, one email at a time. In a batch of 10 the model judged UHB's "Release 291568
    // DAP" emails "not a truck order" three times (2026-11-10) — their loading table listed
    // JSB303/IA973 and NEZ584/ZB927, which it finds every time when the email is read alone. So an
    // email the batch dropped, but whose text has plate-like numbers, is read again on its own.
    // Still nothing → a warning in the server log. (The dashboard's "Check by hand" list was
    // removed 2026-11-12, S40: in 3 days it listed only confirmations and replies, no missed order.)
    if (AI_EXTRACT) {
      for (let k = 0; k < keptEmails.length; k++) {
        const ext = extractions[k];
        if (ext && ext.relevant && ext.orders.length) continue;
        const email = keptEmails[k];
        const text  = `${email.subject || ''}\n${stripHtml(email.body || '')}\n${email.attachmentText || ''}`;
        const plates = extractPlates(text);
        if (!plates.length) continue;
        try {
          const [alone] = await extractOrders([email]);
          if (alone && alone.relevant && alone.orders.length) {
            console.log(`Extraction: "${email.subject}" — skipped in the batch, read alone: ${alone.orders.map(o => o.plates.join('/')).join(', ')}`);
            extractions[k] = alone;
          } else {
            console.warn(`Extraction: "${email.subject}" from ${email.from} has plate-like numbers (${plates.slice(0, 4).join(', ')}) but is not read as a truck order — check it`);
            results[kept[k].ri].possiblyMissed = plates.slice(0, 4);
            if (isConfirmed(email.from) && senderOf(email.from) !== PRK_TERMINAL_SENDER) noteUnread(email);
          }
        } catch (err) {
          console.warn(`Extraction: re-reading "${email.subject}" failed — ${err.message}`);
        }
      }
    }

    // A truck read without its cargo (owner, 2026-11-12: UHB Agro's "Release 291568 DAP" tables —
    // NUF146, NCP997, LHI945 came in blank, "cargo not identified", although the subject and every
    // row say DAP; run again the model finds it, so it is an occasional miss). In order:
    //   1. the cargo the other trucks of the same email have, when they all agree;
    //   2. the release number the email names (owner, 2026-11-12: "a release is always given to a
    //      specific cargo from a specific vessel") — its product, and bulk when the release is bulk;
    //   3. the email read again on its own;
    //   4. the one known cargo the email's subject / text names (config/cargo.xlsx).
    let releaseRows = null;   // fetched once, only when a truck still has no cargo
    const releaseFor = async email => {
      if (!releaseRows) {
        try { releaseRows = await require('../core/owners').fetchReleases(); }
        catch (err) { console.warn(`Cargo: release list unavailable — ${err.message}`); releaseRows = []; }
      }
      const text = `${email.subject || ''}\n${stripHtml(email.body || '')}\n${email.attachmentText || ''}`;
      const numbers = new Set(text.match(/\b\d{6,10}\b/g) || []);
      const hits = releaseRows.filter(r => (r.numbers || []).some(n => numbers.has(String(n.value))));
      const products = [...new Set(hits.map(r => r.product))];
      return products.length === 1 ? hits[0] : null;   // two different products → not sure, skip
    };
    for (let k = 0; k < keptEmails.length; k++) {
      const ext = extractions[k];
      const blank = ext?.relevant ? ext.orders.filter(o => !String(o.cargo || '').trim()) : [];
      if (!blank.length) continue;
      const email = keptEmails[k];
      const fill = (o, cargo, how) => {
        o.cargo = cargo;
        console.log(`Cargo: ${o.plates.join('/')} in "${email.subject}" was read without cargo — "${cargo}" (${how})`);
      };
      const known = [...new Set(ext.orders.map(o => String(o.cargo || '').trim()).filter(Boolean))];
      if (known.length === 1) { for (const o of blank) fill(o, known[0], 'the other trucks of this email'); continue; }
      const rel = await releaseFor(email);
      if (rel) {
        const no = (rel.numbers || [])[0];
        for (const o of blank) {
          fill(o, rel.product, `release ${no ? no.value : ''}: ${rel.buyer}, ${rel.vessel || 'vessel not set'}${rel.bulk ? ', bulk' : ''}`);
          if (rel.bulk) { o.bulk = true; o.bulkFromRelease = true; }
        }
        continue;
      }
      if (AI_EXTRACT) {
        try {
          const [alone] = await extractOrders([email]);
          const pk = o => (o.plates || []).map(p => normalizePlate(p)).sort().join('|');
          for (const o of blank) {
            const same = (alone?.orders || []).find(a => pk(a) === pk(o) && String(a.cargo || '').trim());
            if (same) { fill(o, String(same.cargo).trim(), 'the email read again alone'); if (same.bulk && !o.bulk) o.bulk = true; }
          }
        } catch (err) {
          console.warn(`Cargo: re-reading "${email.subject}" failed — ${err.message}`);
        }
      }
      const still = blank.filter(o => !String(o.cargo || '').trim());
      if (!still.length) continue;
      const { findCargoInText } = require('../core/cargoList');
      const hit = findCargoInText(email.subject || '') || findCargoInText(`${stripHtml(email.body || '')}\n${email.attachmentText || ''}`);
      if (hit) for (const o of still) fill(o, hit.cargo, 'named in the email');
      else for (const o of still) console.warn(`Cargo: ${o.plates.join('/')} in "${email.subject}" — no cargo found; fix it in the truck window`);
    }

    // Bulk only on evidence in this truck's own email. The model works on 10 emails per call and
    // marked MML743//SN216 bulk (2026-11-10) although its email and waybill say "Amonio sulfatas
    // (600) gran." — bagged; run alone it said bagged every time, so the flag bled over from a
    // neighbouring bulk email. Kept bulk: the email says BULK / palaidas / birios, or the cargo
    // is MOP potash (always bulk here). A bag size in the cargo name ("(600)") is never bulk.
    const BULK_WORDS = /\bbulk\b|palaid|\bbiri(os|ų|ai)?\b/i;
    const MOP_CARGO  = /\b[gs]?mop\b|kalio\s+chlorid/i;
    const BAG_SIZE   = /\(\s*\d{3,4}\s*(kg)?\s*\)|\bpo\s+\d{3,4}\s*kg\b|\bbig\s*bags?\b|\bBB\b/i;
    keptEmails.forEach((email, k) => {
      const ext = extractions[k];
      if (!ext?.relevant) return;
      const text = `${email.subject || ''}\n${stripHtml(email.body || '')}\n${email.attachmentText || ''}`;
      for (const o of ext.orders) {
        if (!o.bulk) continue;
        // A bulk release named in the email is evidence too (S54).
        const keep = !BAG_SIZE.test(o.cargo || '') && (MOP_CARGO.test(o.cargo || '') || BULK_WORDS.test(text) || o.bulkFromRelease);
        if (!keep) {
          console.log(`Bulk: ${o.plates.join('/')} "${o.cargo}" — the model said bulk, but its email does not (no BULK/palaidas/MOP${BAG_SIZE.test(o.cargo || '') ? ', and the cargo names a bag size' : ''}) → bagged`);
          o.bulk = false;
        }
      }
    });

    // One truck listed twice in one email is one load (owner, 2026-11-12): MOB272//PS118 came with
    // Važtaraštis-46 (8 t) and -47 (16 t); the model gave one order per waybill and only the first
    // (8 t) was kept. Bagged orders of the same email with the same plates and cargo become one,
    // their weights added (the bag count follows from the weight). Different cargo stays apart.
    const plateKey = o => (o.plates || []).map(p => String(p).replace(/[^a-z0-9]/gi, '').toLowerCase()).sort().join('|');
    const cargoKey = o => String(o.cargo || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
    keptEmails.forEach((email, k) => {
      const ext = extractions[k];
      if (!ext?.relevant || (ext.orders || []).length < 2) return;
      const merged = [];
      for (const o of ext.orders) {
        const same = !o.bulk && merged.find(m => !m.bulk && plateKey(m) === plateKey(o) && cargoKey(m) === cargoKey(o));
        if (!same) { merged.push(o); continue; }
        const before = Number(same.weight) || 0;
        same.weight = before + (Number(o.weight) || 0);
        if (!same.driver && o.driver) same.driver = o.driver;
        console.log(`Merge: ${o.plates.join('/')} is in "${email.subject}" twice — one load, weight ${before} + ${Number(o.weight) || 0} = ${same.weight}`);
      }
      ext.orders = merged;
    });

    // Several waybills for one truck are one load: the truck's weight is their sum. The model
    // took one of two 12 t waybills for MLL371//RZ817 (2026-11-10). Checked here without the
    // model: a one-truck, non-bulk order whose email has 2+ waybills, each with a readable
    // quantity, gets their sum when the extracted weight differs from it.
    keptEmails.forEach((email, k) => {
      const ext = extractions[k];
      const texts = email.attachmentTexts || [];
      if (!ext?.relevant || ext.orders.length !== 1 || ext.orders[0].bulk || texts.length < 2) return;
      // S66: one važtaraštis counts once — by its number ("KROVINIO VAŽTARAŠTIS JVKBP-1592"), else
      // its whole text — however many times it is attached or forwarded.
      const seen = new Set();
      const unique = texts.filter(t => {
        const no = (t.match(/VA[ŽZ]TARA[ŠS]TIS\s+([A-Z]{2,8}-\d{3,8})/i) || [])[1];
        const key = no ? no.toUpperCase() : t;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      if (unique.length < 2) return;
      const weights = unique.map(waybillWeightKg);
      if (weights.some(w => !w)) return;
      const sum = weights.reduce((a, b) => a + b, 0);
      // S66: more than one truck carries is a wrong reading, never a truck's weight.
      if (sum > MAX_TRUCK_KG) {
        console.warn(`Weight: ${ext.orders[0].plates.join('/')} — ${weights.length} waybills add up to ${sum} kg, more than one truck carries (${MAX_TRUCK_KG} kg); not used`);
        return;
      }
      if (Number(ext.orders[0].weight) !== sum) {
        console.log(`Weight: ${ext.orders[0].plates.join('/')} has ${weights.length} waybills (${weights.join(' + ')} kg) — weight ${ext.orders[0].weight || 'none'} → ${sum}`);
        ext.orders[0].weight = sum;
      }
    });

    // S63: a bag size is not a truck's weight. A bagged truck read with 1 500 kg or less (the
    // bag-size range — "…, 600 kg" in the cargo name) was misread: NUA522 and MUH662 got 1-bag,
    // 601 kg PRK drafts (2026-11-16). The real quantity is taken from the email without the
    // model — a written weight ("24 t", "24 000 kg"), else a bare number of tonnes on its own line
    // — and only when the email has one truck. Not found → the weight is left empty, so the truck
    // stops with "no weight" for a person instead of being filed wrong (RULES.md Rule 4).
    keptEmails.forEach((email, k) => {
      const ext = extractions[k];
      if (!ext?.relevant) return;
      for (const o of ext.orders) {
        const w = Number(o.weight) || 0;
        if (o.bulk || !(w > 0 && w <= 1500)) continue;
        const body = stripHtml(email.body || '');
        const text = `${email.subject || ''}\n${body}\n${email.attachmentText || ''}`;
        const real = ext.orders.length === 1 ? (extractWeight(text) || bareTonnesKg(body)) : 0;
        console.log(`Weight: ${o.plates.join('/')} in "${email.subject}" was read as ${w} kg — a bag size, not a truck load → ${real ? real + ' kg (from the email text)' : 'left empty: enter it in the truck window'}`);
        o.weight = real || '';
      }
    });

    // S64: trucks that waited for today go first, as if their email had just arrived — a new
    // email changing one of them (S59) then finds it on the list.
    const waiting = loadHeld();
    const due = waiting.filter(h => h.date <= todayString());
    if (due.length) {
      saveHeld(waiting.filter(h => h.date > todayString()));
      for (const h of due.reverse()) {
        const ri = results.push({ id: h.email.id, subject: h.email.subject, from: h.email.from, date: h.email.date, body: h.email.body,
          plates: [], driver: '', cargo: '', status: 'no_plates', skipReason: '' }) - 1;
        kept.unshift({ email: h.email, ri });
        extractions.unshift({ relevant: true, orders: [{ ...h.order, released: h }] });
        console.log(`Load day: ${h.plate} waited for ${h.date} ("${h.email.subject}") — on today's list now`);
      }
    }
    let heldNow = 0;

    // 4) Persist each email's orders into today's Excel.
    for (let k = 0; k < kept.length; k++) {
      const { email, ri } = kept[k];
      const ext    = extractions[k] || { relevant: false, orders: [] };
      const result = results[ri];

      if (!ext.relevant || !ext.orders.length) {
        result.status     = ext.relevant ? 'no_plates' : 'ignored';
        result.skipReason = ext.relevant ? '' : 'Not a truck order';
        continue;
      }

      const savedPlates   = [];
      const skippedPlates = [];
      const heldPlates    = [];
      const drivers       = [];

      for (const order of ext.orders) {
        const plate = order.plates.join('//');
        result.plates.push(...order.plates);
        if (order.driver) drivers.push(order.driver);
        if (order.cargo && !result.cargo) result.cargo = order.cargo;

        // S59 (owner, 2026-11-13): "recognise email chains and apply corrections" — a later email
        // from the same company names a truck we already have, with more plates or another
        // trailer (we asked for the trailer, they sent it). That truck takes the new plates; its
        // PRK draft is corrected in KIPIS by the server. Never a truck already done / cancelled.
        // S64c (owner, 2026-11-24: "make the loads in Tomorrow be as interactable as for Today"): a
        // truck whose email gives a later day is an order of that day at once — its row in that
        // day's Excel, its record in that day's file — so it is filed, emailed and printed like
        // today's, and on its day it simply is one of today's. A follow-up email without a day
        // about a truck of a later day (same company, a shared plate, nothing open today) belongs
        // to that day too. Trucks still on the old waiting list come in through order.released.
        const forDay = order.released ? null : (loadDay(order.plates, email) || laterDayFor(order.plates, email.from));
        if (forDay) {
          heldPlates.push(`${plate} → ${forDay}`);
          heldNow++;
        }
        // A truck of yesterday this email of today is about comes to today (owner, 2026-12-02).
        if (!forDay && !order.released) {
          const moved = autoFromYesterday(order, email);
          if (moved) order.released = moved;
        }

        const fix =plateCorrectionFor(order.plates, email.from, forDay ? [forDay] : undefined);
        if (fix) {
          const r = applyPlateChange(fix.id, plate, { actor: 'email', why: `"${email.subject}"` });
          if (r.error) {
            // Not a new truck either: the reply is about this one. Say why on it and move on.
            console.warn(`Plates: ${plate} in "${email.subject}" corrects ${fix.plate}, but — ${r.error}`);
            orderStore.plateAmendResult(fix.id, { ok: false, detail: `"${email.subject}" gives the plates ${plate} — not applied: ${r.error}` });
            skippedPlates.push(plate);
            continue;
          }
          if (!r.unchanged) { plateChanges++; savedPlates.push(plate); continue; }
        }

        saveEmailData(plate, {
          from:        email.from,
          subject:     email.subject,
          date:        email.date ? new Date(email.date).toISOString() : '',
          body:        email.body,
          messageId:   email.id,
          attachments: email.attachments || [],
        });

        try {
          const saveResult = appendOrderRow({
            plate,
            driver:   order.driver,
            cargo:    order.cargo,
            weight:   order.bulk ? '' : order.weight,
            bulk:     order.bulk,
            sender:   email.from,
            received: formatReceived(email.date),
            date:     forDay || undefined,
          });
          if (saveResult.skipped) updateOrderCargo(plate, order.cargo, order.bulk ? '' : order.weight, forDay || undefined);
          if (saveResult.saved) savedPlates.push(plate);
          else skippedPlates.push(plate);

          // State-store record, keyed on plate + source email so a repeat plate from a
          // different email gets its own order rather than colliding.
          // Only a human-confirmed sender goes straight to the work queue; everyone else
          // waits for explicit confirmation (SECURITY.md — senders are spoofable).
          const tracked = ensureOrder({
            plate,
            cargo:     order.cargo,
            weight:    order.bulk ? '' : order.weight,
            bulk:      order.bulk,
            sender:    email.from,
            received:  formatReceived(email.date),
            messageId: email.id,
            subject:   email.subject,
            state:     isConfirmed(email.from) ? 'ready' : 'needs_human',
            date:      forDay || undefined,
          });
          if (tracked && forDay && !(tracked.history || []).some(h => /^for \d{4}-/.test(h.detail || ''))) {
            orderStore.setState(tracked.id, tracked.state, { actor: 'intake', detail: `for ${forDay}: the email of ${formatReceived(email.date)} gives that day — an order of that day from now on` });
            console.log(`Load day: ${plate} is an order of ${forDay} (${tracked.id}, "${email.subject}")`);
          }
          if (tracked) handOnDraftOfSameEmail(tracked);
          // A truck off the waiting list whose record of today was cancelled when it was sent to a
          // later day (or taken to today twice) is that same truck again: open it, to be filed as
          // normal (owner, 2026-11-24, KTU519//FD377 taken back to today: "now automatically
          // marked as done. that wont do"). A done record is another trip and is left alone.
          if (tracked && order.released && tracked.state === 'cancelled') {
            const open = isConfirmed(email.from) ? 'ready' : 'needs_human';
            orderStore.setState(tracked.id, open, { actor: 'operator', detail: `back on today's list from the waiting list (was for ${order.released.date}) — filed as normal` });
            Object.assign(tracked, orderStore.getOrder(tracked.id));
          }
          // ensureOrder no-ops on an existing key (e.g. this email got reprocessed after the
          // PDF-parsing fix) — make sure a freshly-extracted cargo/weight still lands on it.
          if (tracked && (!tracked.cargo || !tracked.weight)) {
            orderStore.updateOrderFields(tracked.id, {
              cargo:  !tracked.cargo && order.cargo ? order.cargo : undefined,
              weight: !tracked.weight && !order.bulk && order.weight ? order.weight : undefined,
            });
          }
          // S55: where it unloads — from the model, else a labelled place in the email / attachments.
          if (tracked && order.released && !(tracked.history || []).some(h => /waited for its day/.test(h.detail || ''))) {
            orderStore.setState(tracked.id, tracked.state, { actor: 'intake', detail: order.released.auto
              ? `waited for its day: taken from ${order.released.fromYesterday} to today automatically — this email of ${formatReceived(email.date)} is about that truck`
              : order.released.fromYesterday
              ? `waited for its day: taken from ${order.released.fromYesterday} to today by the operator (email of ${formatReceived(email.date)})`
              : `waited for its day: the email of ${formatReceived(email.date)} gives ${order.released.date}${order.released.changedFrom ? `; the sender changed ${order.released.changedFrom} to ${plate}` : ''}` });
          }
          const unloading = order.unloading || deliveryFromText(`${stripHtml(email.body || '')}\n${email.attachmentText || ''}`);
          if (tracked && unloading) orderStore.setUnloading(tracked.id, unloading);
          // Taken to today with its PRK still a draft (owner, 2026-11-24): today's order carries
          // that same draft and waits for Pateikti — no second PRK is filed.
          const carriedPrk = order.released?.prk;
          if (tracked && carriedPrk?.number && !tracked.docs?.PRK?.number) {
            orderStore.attachDocument(tracked.id, { type: 'PRK', number: carriedPrk.number, status: carriedPrk.status || 'Ruošiamas' }, { actor: order.released.auto ? 'intake' : 'operator' });
            if (order.released.loadsFrom && !tracked.loadsFrom) orderStore.setLoadsFrom(tracked.id, order.released.loadsFrom);
            orderStore.setState(tracked.id, 'drafted', { actor: order.released.auto ? 'intake' : 'operator', detail: `PRK draft saved (Saugoti): ${carriedPrk.number} — carried from ${order.released.fromYesterday || order.released.from} with it; waiting for Pateikti` });
            if (!orderStore.isFuture(tracked.id)) require('../core/doneTracker').markDone(plate);
          }
          const gp = order.released?.gatePass;
          if (tracked && gp) {
            const from = order.released.fromYesterday || order.released.from;
            if (gp.dispatchSent) orderStore.carryDispatchSent(tracked.id, gp.dispatchSent, from);
            if (gp.ordered && !tracked.docs?.PRK?.number && ['ready', 'needs_human', 'received', 'failed'].includes(tracked.state)) {
              orderStore.setState(tracked.id, 'gate_pass_ordered', { actor: 'intake', detail: `gate pass ordered on ${from} — carried with it; PRK after the weight` });
              Object.assign(tracked, orderStore.getOrder(tracked.id));
            }
          }
          // Only a confirmed sender's email may replace another truck (senders are spoofable).
          if (tracked && isConfirmed(email.from)) replaceSwappedTrucks(tracked, email);
        } catch (err) {
          result.status     = 'error';
          result.skipReason = err.message;
          if (order.released?.auto) {
            // Taken automatically and not saved today: yesterday's record opens again as it was.
            orderStore.setState(order.released.fromYesterday, order.released.restore, { actor: 'intake', detail: `not taken to today after all — ${err.message}` });
          } else if (order.released) saveHeld([...loadHeld(), order.released]);   // not lost: tried again at the next check
        }
      }

      result.driver = drivers.join(', ');
      if (result.status !== 'error') {
        if (savedPlates.length)        result.status = 'saved';
        else if (skippedPlates.length) { result.status = 'skipped'; result.skipReason = 'Plates already in Excel'; }
        else if (heldPlates.length)    { result.status = 'scheduled'; result.skipReason = `For a later day: ${heldPlates.join(', ')}`; }
      }
    }

    const saved    = results.filter(r => r.status === 'saved').length;
    const skipped  = results.filter(r => r.status === 'skipped').length;
    const noplates = results.filter(r => r.status === 'no_plates').length;
    // "ignored" covered two different things — say which: a sender on the Not-Check list, or an
    // email the model did not read as a truck order (the UHB release emails hid in this count).
    const ignored  = results.filter(r => r.status === 'ignored' && r.skipReason === 'Sender in Not Check list').length;
    const notOrder = results.filter(r => r.status === 'ignored' && r.skipReason !== 'Sender in Not Check list').length;
    const missed   = results.filter(r => r.possiblyMissed).length;

    const cargoFilled = 0; // deterministic cargo back-fill paused while AI extraction is on

    let prkMarked = 0;
    try {
      prkMarked = await markConfirmedPlatesDone();
    } catch (err) {
      console.error('PRK confirmation scan failed:', err.message);
    }

    console.log(`Gmail processed: ${results.length} new emails — ${saved} saved, ${skipped} duplicate, ${noplates} no plates, ${notOrder} not truck orders${missed ? ` (${missed} with plate-like numbers — check)` : ''}, ${ignored} from Not-Check senders; ${cargoFilled} cargo row(s) back-filled; ${prkMarked} plate(s) marked done from PRK confirmations`);

    return { emails: results, summary: { total: results.length, saved, skipped, noplates, notOrder, missed, cargoFilled, prkMarked, plateChanges, held: heldNow } };
}

// A poll (manual click or auto-timer) already in flight — the other must wait rather than
// run concurrently and race on the same Excel/order-state files.
let pollInProgress = false;

// The last check (button or timer), for the dashboard: { at, by, summary } or { at, by, error }.
let lastCheck = null;

// One mail check, whoever asked (the Check mail button or the server's timer). Returns the
// result, or null when a check is already running. Throws what the check throws.
async function checkMail({ max = 100, query = 'in:inbox', by = 'button' } = {}) {
  if (pollInProgress) return null;
  pollInProgress = true;
  try {
    const result = await pollAndProcessEmails({ max, query });
    // Incoming trucks (ANT VARTU → Yara's documents): never fails the mail check.
    try { await require('../core/incomingTrucks').scan(); } catch (err) { console.error('Incoming trucks:', err.message); }
    // Container BL files (BL, containers, plates, PTA from the carrier): never fails the mail check.
    try { await require('../core/containerFiles').scan(); } catch (err) { console.error('Container files:', err.message); }
    lastCheck = { at: new Date().toISOString(), by, summary: result.summary };
    return result;
  } catch (err) {
    lastCheck = { at: new Date().toISOString(), by, error: err.message === 'AUTH_REQUIRED' ? 'mail login failed' : err.message };
    throw err;
  } finally {
    pollInProgress = false;
  }
}

// GET /gmail/emails — fetch new emails, auto-extract and save to Excel
router.get('/emails', async (req, res) => {
  try {
    const max   = parseInt(req.query.max) || 30;
    const query = req.query.q || 'in:inbox';
    const result = await checkMail({ max, query, by: 'button' });
    if (!result) return res.status(409).json({ error: 'BUSY', message: 'A mail check is already in progress — try again in a moment.' });
    res.json(result);
  } catch (err) {
    if (err.message === 'AUTH_REQUIRED') {
      return res.status(401).json({ error: 'AUTH_REQUIRED', message: 'Gmail token expired — please reconnect.' });
    }
    res.status(500).json({ error: err.message });
  }
});

// GET /gmail/last — the last check
router.get('/last', (req, res) => res.json({ ...(lastCheck || {}),
  // The dashboard's Tomorrow tab shows these as trucks (owner, 2026-11-18), so a card's details too.
  waiting: loadHeld().map(h => ({ plate: h.plate, date: h.date, cargo: h.order?.cargo || '', weight: h.order?.weight || '',
    bulk: !!h.order?.bulk, driver: h.order?.driver || '', sender: h.email?.from || '',
    company: require('../core/senderCompanies').deriveCompany(h.email?.from || ''), subject: h.email?.subject || '' }))
    .sort((a, b) => a.date.localeCompare(b.date)),
  unread: unreadNow() }));

// POST /gmail/held/today { plate } — the operator takes a waiting truck onto today's list
// (to prepare its PRK the day before, or when the day was read wrong). The next mail check adds it.
router.post('/held/today', (req, res) => {
  const held = loadHeld();
  const h = held.find(x => x.plate === String(req.body?.plate || ''));
  if (!h) return res.status(404).json({ error: 'No such truck is waiting.' });
  console.log(`Load day: ${h.plate} (was for ${h.date}) taken onto today's list by the operator`);
  h.date = todayString();
  saveHeld(held);
  res.json({ ok: true });
});

// POST /gmail/yesterday/today { id } — a truck of yesterday that had no PRK and calls today
// (owner, 2026-11-20: "From yesterday" tab). It goes on the waiting list for today with its email,
// and the next mail check takes it through today's intake — today's Excel, order and auto-filing —
// exactly as a truck held for its day. Yesterday's record is cancelled, so it is listed once.
router.post('/yesterday/today', async (req, res) => {
  const o = orderStore.getOrder(String(req.body?.id || ''));
  const date = o && orderStore.dateOf(o.id);
  if (!o || !orderStore.previousDays().includes(date)) return res.status(404).json({ error: 'Not a truck of yesterday.' });
  if (orderStore.CLOSED_STATES.includes(o.state)) return res.json({ error: `${o.plate} is already ${o.state}.` });
  // A PRK still Ruošiamas (a draft, not submitted) may go too (owner, 2026-11-24, MEO429//ZN345:
  // "move it to today before completing it, so that it logs correctly"). Today's filing then finds
  // that draft in KIPIS's PRK list (server.js listedPrkFor) and adopts it — no second PRK.
  const prkDraft = o.docs?.PRK?.number && o.state === 'drafted' && /ruošiamas/i.test(o.docs.PRK.status || '');
  if (o.docs?.PRK?.number && !prkDraft) return res.json({ error: `${o.plate} has PRK ${o.docs.PRK.number} — use its buttons here instead.` });
  if (o.email?.from === 'KIPIS') return res.json({ error: `${o.plate} came from KIPIS — it has no email to take to today.` });
  const { findByMessageId } = require('../core/emailCache');
  let mail = findByMessageId(o.email?.messageId, date);
  if (!mail && /^\d+$/.test(String(o.email?.messageId || ''))) {
    try { const m = await fetchMessage(o.email.messageId); mail = m && { ...m, messageId: m.id }; } catch { /* below */ }
  }
  if (!mail) return res.json({ error: `The email of ${o.plate} is not stored any more — add it to today by hand.` });
  const { excelRow } = require('../core/dispatchEmail');
  const row = excelRow(date, o.plateNorm) || {};
  const order = {
    plates: String(o.plate).split(/\/+/).filter(Boolean), driver: row.Driver || '', cargo: o.cargo || '',
    weight: o.weight || '', bulk: !!o.bulk, unloading: o.unloading || '',
  };
  const email = { id: String(mail.messageId || mail.id || o.email.messageId), from: mail.from || o.email.from, subject: mail.subject || o.email.subject,
    date: mail.date || '', body: mail.body || '', attachments: mail.attachments || [], attachmentText: '' };
  const held = loadHeld().filter(h => squash(h.plate) !== squash(o.plate));
  held.push({ date: todayString(), plate: order.plates.join('//'), order, email, heldAt: new Date().toISOString(), fromYesterday: o.id,
    // The draft's loading data goes with it (vessel, lot, owner, gross kg): the dispatch email,
    // the terminal's routing and the weight checks read it (MLL365//RZ815, 2026-11-26: today's
    // record had the draft but no vessel).
    ...(prkDraft ? { prk: { number: o.docs.PRK.number, status: o.docs.PRK.status }, loadsFrom: o.loadsFrom || null } : {}),
    ...gatePassOf(o) });
  saveHeld(held);
  orderStore.setState(o.id, 'cancelled', { actor: 'operator', detail: `taken to today (${todayString()}) — it called; ${prkDraft ? `its PRK draft ${o.docs.PRK.number} goes with it` : gatePassOf(o).gatePass ? 'its ordered gate pass goes with it' : "filed again through today's intake"}` });
  console.log(`From yesterday: ${o.plate} (${o.id}) taken to today by the operator — on today's list at the next mail check`);
  res.json({ ok: true });
});

module.exports = router;
module.exports.checkMail = checkMail;
module.exports.cancelForWaybill = cancelForWaybill;
module.exports.isCancelledWaybill = isCancelledWaybill;
module.exports.isWithdrawal = isWithdrawal;
module.exports.cancelWithdrawn = cancelWithdrawn;
module.exports.loadDay = loadDay;
module.exports.handOnDraftOfSameEmail = handOnDraftOfSameEmail;
module.exports.newPart = newPart;
module.exports.holdTruck = holdTruck;
module.exports.laterDayFor = laterDayFor;
module.exports.autoFromYesterday = autoFromYesterday;
