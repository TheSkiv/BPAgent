const fs   = require('fs');
const { readJson, writeJson } = require('./jsonFile');
const path = require('path');
const XLSX = require('xlsx');
const { todayString, todayFilePath } = require('./dateManager');
const { getEmailData } = require('./emailCache');

const DATA_DIR = process.env.DATA_DIR || 'C:\\PortSystem\\data';

// Lifecycle. `needs_human`, `failed` and `cancelled` are terminal-ish side states.
// `gate_pass_ordered`: terminal@bpa.lt sent the PRK-request email to KKT dispatch for a BULK
// order — that's the gate pass, not completion. The truck is still open until actually done.
// `submitted`: the operator pressed Pateikti on PortSystem's draft (seen in KIPIS's PRK list,
// ROADMAP A18) — the dispatch email still has to go out; the terminal's copy of it closes it.
const STATES = [
  'received', 'ready', 'filing', 'drafted', 'submitted', 'verified', 'gate_pass_ordered', 'to_print', 'done',
  'needs_human', 'failed', 'cancelled',
];
const CLOSED_STATES = ['done', 'cancelled'];

function statePath(date) {
  return path.join(DATA_DIR, `orders_state_${date || todayString()}.json`);
}

function normalizePlate(str) {
  return String(str || '').replace(/[\s/\\]+/g, '').toLowerCase();
}

function load(date) {
  const p = statePath(date);
  const db = readJson(p, { seq: 0, orders: [] });
  return { seq: db.seq || 0, orders: Array.isArray(db.orders) ? db.orders : [] };
}

function save(db, date) {
  writeJson(statePath(date), db, 1);
}

// An order id starts with its day ("2026-11-10-003"), which names the file it lives in — so an
// order from yesterday can be opened, sent and closed without the caller knowing its date.
function dateOf(id) {
  const m = String(id || '').match(/^(\d{4}-\d{2}-\d{2})-/);
  return m ? m[1] : undefined;
}

function logHistory(order, actor, action, detail) {
  order.history.push({ at: new Date().toISOString(), actor, action, detail: detail || '' });
  order.updatedAt = new Date().toISOString();
}

// Identity is (plate + source email), NOT plate alone — the same truck can legitimately be
// ordered twice in one day. Reprocessing the same email stays idempotent; a second order from
// a different email creates a second record.
// A truck's plates now, or plates it had before the operator corrected them (S57) — a re-sent
// order table with the old plates is the same truck, not a new one.
const isPlateOf = (o, norm) => o.plateNorm === norm || (o.previousPlates || []).includes(norm);

function identityKey(plate, messageId, cargo) {
  return `${normalizePlate(plate)}|${messageId || 'nomsg'}|${messageId ? '' : String(cargo || '').toLowerCase()}`;
}

const senderAddress = from => (String(from || '').match(/<([^>]+)>/) || [, from || ''])[1].trim().toLowerCase();
// "RE: Fw: : Release 291568  DAP" and "Release 291568 DAP" are one thread. Lithuanian Outlook
// writes "Ats.:" / "Pers.:" with a dot (2026-11-19: KCR198//NL033 replies became new orders).
const threadSubject = s => String(s || '').replace(/^(\s*(re|fw|fwd|aw|sv|ats|pers)\.?\s*:|\s*[:\-–—]+)+/i, '').replace(/\s+/g, ' ').trim().toLowerCase();

// date: the load day (YYYY-MM-DD) — a truck whose email gives a later day is an order of that day
// from the start, in that day's file (owner, 2026-11-24: "make the loads in Tomorrow be as
// interactable as for Today"). Default today.
function ensureOrder({ plate, cargo, weight, bulk, grossWeight, sender, received, messageId, subject, state, date }) {
  if (!plate) return null;
  const day = date || todayString();
  const db = load(day);

  // A truck still open (anywhere from received through gate_pass_ordered) blocks a same-day
  // repeat entirely, regardless of source email — Transwina reply-threads often re-quote an old
  // booking, which re-triggers extraction of the same plate pair from a new message. Only once
  // the earlier booking is closed (done/cancelled) does a repeat count as a legitimate second
  // trip and get its own record.
  const activeExisting = db.orders.find(o => isPlateOf(o, normalizePlate(plate)) && !CLOSED_STATES.includes(o.state));
  if (activeExisting) return activeExisting;

  // A closed truck named again by the same sender under the same subject is an updated order
  // table, not a second trip (owner's rule, 2026-11-11: UHB re-sends "Release 291568 DAP …" with
  // the trucks already ordered still in it). A different subject still counts as a new trip.
  const sameThread = subject && db.orders.find(o => isPlateOf(o, normalizePlate(plate))
    && senderAddress(o.email?.from) === senderAddress(sender)
    && threadSubject(o.email?.subject) === threadSubject(subject));
  if (sameThread) return sameThread;

  const key = identityKey(plate, messageId, cargo);
  const existing = db.orders.find(o => o.key === key);
  if (existing) return existing;

  db.seq += 1;
  const order = {
    id:        `${day}-${String(db.seq).padStart(3, '0')}`,
    key,
    plate,
    plateNorm: normalizePlate(plate),
    cargo:       cargo  || '',
    weight:      weight || '',
    grossWeight: grossWeight || '',
    bulk:      !!bulk,
    state:     state && STATES.includes(state) ? state : 'received',
    email:     { messageId: messageId || '', from: sender || '', subject: subject || '', received: received || '' },
    docs:      {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    history:   [],
  };
  logHistory(order, 'intake', 'created', `plate ${plate}`);
  db.orders.push(order);
  save(db, day);
  return order;
}

// A record taken to another day (today, or a later day — S64c) whose PRK draft went with it: the
// order it went to owns that draft. setState writes the note as "drafted → cancelled — taken to
// …", so the test is not anchored to the start (it was, and never matched — 2026-11-24, KTU519).
// moveToDay writes "its PRK <n> goes with it" (a submitted PRK, not only a draft) — same meaning.
const handedOnDraft = o => o.state === 'cancelled' && (o.history || []).some(h =>
  /(^|— )taken to (today|\d{4}-\d\d-\d\d)/.test(h.detail || '') && /PRK (draft )?\S+ goes with it/.test(h.detail || ''));

// Owner, 2026-12-02 (MML748, MML743 moved to tomorrow after Pateikti): "Move to tomorrow" in the
// dispatch email. The truck — with its PRK, sent email, loading data and history — becomes a record
// of `day` (a new id, since the id names the file); the old record is cancelled with the note
// handedOnDraft reads, so the KIPIS sync, the filing check and the cleanup follow the PRK to the
// new record. Returns { order } (the new record) or { error }.
function moveToDay(id, day, { actor = 'operator', detail = '' } = {}) {
  const from = dateOf(id);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '') || day === from) return { error: `Not another day: ${day}` };
  const src = getOrder(id, from);
  if (!src) return { error: 'Order not found' };
  if (CLOSED_STATES.includes(src.state)) return { error: `${src.plate} is already ${src.state}.` };
  const db = load(day);
  if (db.orders.some(o => isPlateOf(o, src.plateNorm) && !CLOSED_STATES.includes(o.state))) {
    return { error: `${src.plate} already has an open order on ${day}.` };
  }
  db.seq += 1;
  const order = JSON.parse(JSON.stringify(src));
  order.id = `${day}-${String(db.seq).padStart(3, '0')}`;
  logHistory(order, actor, 'moved', `taken from ${src.id} (${from}) to ${day}${detail ? ' — ' + detail : ''}`);
  db.orders.push(order);
  save(db, day);
  const n = src.docs?.PRK?.number;
  setState(src.id, 'cancelled', { actor, date: from, detail: `taken to ${day} (${order.id}) — ${n ? `its PRK ${n} goes with it` : 'the record goes with it'}${detail ? '; ' + detail : ''}` });
  return { order };
}

// S78 (owner, 2026-12-03, BI297JL//BI674HX: "was doubled, I cancelled one, but now the other one
// doesn't see KIPIS status"): one truck read twice — two records, two PRKs. The operator cancelled
// one, then pressed Pateikti on that one's PRK; the record left kept its own stale draft and never
// saw the submitted PRK. A record cancelled by hand whose PRK is submitted or loaded hands it to the
// one open record of the same plate left (yesterday, today, later days), with the note moveToDay
// writes, so handedOnDraft, the sync and the cleanup follow it there. If the twin has our own
// Ruošiamas draft, that draft becomes `ourDraft` and the sweep deletes it (Rule 7). Only an
// unambiguous case: one twin, not being filed, not waiting for sender confirmation, and no PRK of
// its own other than our unsubmitted draft. A Ruošiamas PRK is never handed on — a draft on a
// cancelled record is left to the cleanup. Returns { twin, draft } or { skipped }.
const PRK_HANDED = /^(pateiktas|patvirtintas|atliktas|u[žz]baigtas)/i;
function handPrkToTwin(id, { status } = {}) {
  const src = getOrder(id, dateOf(id));
  const n = src?.docs?.PRK?.number;
  if (!src || src.state !== 'cancelled' || !n || handedOnDraft(src)) return { skipped: 'no PRK to hand on' };
  if (!(src.history || []).some(h => /cancelled by hand/.test(h.detail || ''))) return { skipped: 'not cancelled by hand' };
  const st = String(status || src.docs.PRK.status || '').split('\n')[0].trim();
  if (!PRK_HANDED.test(st)) return { skipped: `PRK ${n} is ${st || 'not submitted'}` };
  const twins = workDays().flatMap(d => listOrders(d))
    .filter(o => o.id !== src.id && isPlateOf(o, src.plateNorm) && !CLOSED_STATES.includes(o.state));
  if (twins.length !== 1) return { skipped: `${twins.length} open records of ${src.plate}` };
  const twin = twins[0];
  if (['filing', 'needs_human'].includes(twin.state)) return { skipped: `${twin.id} is ${twin.state}` };
  const own = twin.docs?.PRK?.number;
  const ourDraft = !!own && /^ruošiamas/i.test(twin.docs.PRK.status || '')
    && (twin.history || []).some(h => /PRK draft saved/.test(h.detail || '') && (h.detail || '').includes(own));
  if (own && own !== n && !ourDraft) return { skipped: `${twin.id} has its own PRK ${own}` };

  const day = dateOf(src.id);
  const db = load(day);
  const rec = db.orders.find(o => o.id === src.id);
  logHistory(rec, 'operator', 'state', `duplicate of ${twin.id} — taken to ${dateOf(twin.id)} (${twin.id}) — its PRK ${n} goes with it`);
  save(db, day);
  if (own && own !== n) supersedeDraft(twin.id, { number: n, status: st }, { actor: 'kipis' });
  else attachDocument(twin.id, { type: 'PRK', number: n, status: st }, { actor: 'kipis' });
  if (!['submitted', 'verified', 'gate_pass_ordered', 'to_print'].includes(twin.state)) {
    setState(twin.id, 'submitted', { actor: 'kipis', detail: `PRK ${n} (${st}) from the cancelled duplicate ${src.id}${own && own !== n ? `; our draft ${own} goes` : ''}` });
  }
  return { twin: getOrder(twin.id, dateOf(twin.id)), draft: own && own !== n ? own : null };
}

// Days after today that already have orders (trucks whose email gives a later day), oldest first.
function futureDays() {
  const today = todayString();
  try {
    return fs.readdirSync(DATA_DIR).map(f => (f.match(/^orders_state_(\d{4}-\d{2}-\d{2})\.json$/) || [])[1])
      .filter(d => d && d > today).sort();
  } catch { return []; }
}
const listFuture = () => futureDays().flatMap(d => listOrders(d));
// The days whose trucks are still worked on: today, yesterday, and every later day with orders.
const workDays = () => [todayString(), ...previousDays(), ...futureDays()];
const isFuture = id => (dateOf(id) || '') > todayString();

// S57 (owner, 2026-11-13): the operator corrects the plates in the truck's window — the email gave
// only the tractor, or the truck changed on the phone. The plates entered are the ones filed into
// KIPIS. Written "ABC123//DEF456" like every order (KIPIS gets one slash). Returns
// { order } or { error }. Not once a PRK exists: KIPIS holds the old plates on it.
function changePlate(id, input, { actor = 'operator' } = {}) {
  const tokens = String(input || '').toUpperCase().split(/[\s/\\,]+/).map(s => s.trim()).filter(Boolean);
  // "DEF 456" typed with a space is one plate: a letters-only token joins the digits after it.
  const parts = [];
  for (let i = 0; i < tokens.length; i++) {
    if (/^\p{L}{1,4}$/u.test(tokens[i]) && /^\d{1,5}$/.test(tokens[i + 1] || '')) { parts.push(tokens[i] + tokens[i + 1]); i++; }
    else parts.push(tokens[i]);
  }
  if (!parts.length || parts.length > 3) return { error: 'Enter the tractor plate, then the trailer plate, e.g. ABC123/DEF456' };
  const bad = parts.find(p => !/^(?=.*\p{L})(?=.*\d)[\p{L}\d-]{3,10}$/u.test(p));
  if (bad) return { error: `"${bad}" does not look like a licence plate (letters and digits)` };
  const plate = parts.join('//');
  const norm  = normalizePlate(plate);
  const date  = dateOf(id);
  const db    = load(date);
  const order = db.orders.find(o => o.id === id);
  if (!order) return { error: 'Order not found' };
  if (order.plateNorm === norm) return { order, unchanged: true };
  // S59: a PRK that is PortSystem's own Ruošiamas draft is corrected in KIPIS (the caller does it:
  // needsAmend). A submitted PRK, or one a person made, cannot be — Pateikti is human-only.
  const prk = order.docs?.PRK;
  let needsAmend = false;
  if (prk?.number && !/ištrintas|anuliuotas/i.test(prk.status || '')) {
    const ours = (order.history || []).some(h => /PRK draft saved/.test(h.detail || '') && (h.detail || '').includes(prk.number));
    if (!ours || !/^ruošiamas/i.test(prk.status || '')) {
      return { error: `PRK ${prk.number} (${prk.status || '?'}${ours ? '' : ', made by a person'}) already carries ${order.plate} — only PortSystem's own Ruošiamas draft can be corrected automatically; change the plates on it in KIPIS by hand` };
    }
    needsAmend = true;
  }
  const clash = db.orders.find(o => o.id !== id && o.plateNorm === norm && !CLOSED_STATES.includes(o.state));
  if (clash) return { error: `${plate} is already an open truck on the desk (${clash.id})` };
  const old = order.plate;
  order.previousPlates = [...new Set([...(order.previousPlates || []), order.plateNorm])];
  order.plate = plate;
  order.plateNorm = norm;
  logHistory(order, actor, 'fields', `plates ${old} → ${plate}${needsAmend ? ` — PRK ${prk.number} to be corrected in KIPIS` : ''}`);
  if (needsAmend) order.plateAmend = { prk: prk.number, plate, since: new Date().toISOString() };
  save(db, date);
  return { order, old, needsAmend };
}

// S62: the order's weight no longer matches what its PRK draft was saved with (`grossKg` is what
// the draft should carry). Only PortSystem's own Ruošiamas draft is corrected by the machine.
// Returns { order, needsAmend } or { error } (a submitted PRK / one a person made — by hand).
function markWeightAmend(id, grossKg) {
  const date  = dateOf(id);
  const db    = load(date);
  const order = db.orders.find(o => o.id === id);
  if (!order) return { error: 'Order not found' };
  const prk = order.docs?.PRK;
  if (!prk?.number || /ištrintas|anuliuotas/i.test(prk.status || '')) return { order, needsAmend: false };
  const ours = (order.history || []).some(h => /PRK draft saved/.test(h.detail || '') && (h.detail || '').includes(prk.number));
  if (!ours || !/^ruošiamas/i.test(prk.status || '')) {
    return { error: `PRK ${prk.number} (${prk.status || '?'}${ours ? '' : ', made by a person'}) was not changed — only PortSystem's own Ruošiamas draft can be corrected automatically; change the weight in KIPIS by hand` };
  }
  order.weightAmend = { prk: prk.number, grossKg, since: new Date().toISOString() };
  logHistory(order, 'operator', 'fields', `weight changed — PRK ${prk.number} to be corrected in KIPIS (gross ${grossKg} kg)`);
  save(db, date);
  return { order, needsAmend: true };
}

// S62: the outcome. ok → the mark goes and the order remembers the gross now on the draft (the
// release arithmetic, A7, counts it); error → kept and shown, not repeated by itself.
function weightAmendResult(id, { ok, detail, grossKg }) {
  const date  = dateOf(id);
  const db    = load(date);
  const order = db.orders.find(o => o.id === id);
  if (!order) return null;
  if (ok) {
    delete order.weightAmend;
    if (grossKg && order.loadsFrom) order.loadsFrom.grossKg = grossKg;
  } else order.weightAmend = { ...(order.weightAmend || {}), error: detail, at: new Date().toISOString() };
  logHistory(order, 'kipis', 'document', detail);
  save(db, date);
  return order;
}

// S59: the outcome of correcting a PRK draft's plates in KIPIS. ok → the pending mark goes;
// error → kept on the order (shown on the dashboard) and the attempt is not repeated by itself.
function plateAmendResult(id, { ok, detail }) {
  const date  = dateOf(id);
  const db    = load(date);
  const order = db.orders.find(o => o.id === id);
  if (!order) return null;
  if (ok) delete order.plateAmend;
  else order.plateAmend = { ...(order.plateAmend || {}), error: detail, at: new Date().toISOString() };
  logHistory(order, 'kipis', 'document', detail);
  save(db, date);
  return order;
}

// Where the truck unloads (S55, owner 2026-11-12), read from its email or važtaraštis — for the
// CMR's place of delivery. Only filled when empty: a later email does not overwrite it.
function setUnloading(id, text) {
  text = String(text || '').trim();
  if (!text) return null;
  const date  = dateOf(id);
  const db    = load(date);
  const order = db.orders.find(o => o.id === id);
  if (!order || order.unloading) return order || null;
  order.unloading = text;
  logHistory(order, 'intake', 'fields', `unloading place → ${text}`);
  save(db, date);
  return order;
}

// Manual operator edit (cargo/weight/BULK) — always overwrites, unlike the AI back-fill path.
function updateOrderFields(id, { cargo, weight, bulk, grossWeight } = {}) {
  const date  = dateOf(id);
  const db    = load(date);
  const order = db.orders.find(o => o.id === id);
  if (!order) return null;
  const changes = [];
  if (cargo !== undefined)       { order.cargo       = cargo;       changes.push(`cargo → ${cargo}`); }
  if (weight !== undefined)      { order.weight       = weight;      changes.push(`weight → ${weight}`); }
  if (bulk !== undefined)        { order.bulk         = !!bulk;      changes.push(`bulk → ${!!bulk}`); }
  if (grossWeight !== undefined) { order.grossWeight  = grossWeight; changes.push(`grossWeight → ${grossWeight}`); }
  if (!changes.length) return order;
  logHistory(order, 'operator', 'fields', changes.join(', '));
  save(db, date);
  return order;
}

function listOrders(date) {
  return load(date).orders;
}

function getOrder(id, date) {
  return load(date || dateOf(id)).orders.find(o => o.id === id) || null;
}

// All orders for a plate — may be more than one on the same day.
function findByPlate(plate, date) {
  const n = normalizePlate(plate);
  return load(date).orders.filter(o => isPlateOf(o, n));
}

// The order a plate-keyed action should act on: the newest one still open.
function activeOrderForPlate(plate, date) {
  const open = findByPlate(plate, date).filter(o => !CLOSED_STATES.includes(o.state));
  return open.length ? open[open.length - 1] : null;
}

const PRINT_STEP_FROM = '2026-11-11T14:00:00Z';
function needsPrinting(o) {
  if (o.printedAt || (o.createdAt || '') < PRINT_STEP_FROM) return false;
  // Closed while our own PRK is still a draft: a colleague finished the truck on their own PRK and
  // sent the email by hand (EZV710, MOB412 on 2026-11-12) — nothing of ours to print.
  if (o.docs?.PRK?.number && /ruošiamas/i.test(o.docs.PRK.status || '') && !o.dispatchSent) return false;
  return !!o.dispatchSent || (o.history || []).some(h => /PRK draft saved/.test(h.detail || ''));
}

// Documents printed (the print pack opened from the Print step) → the truck is done.
// part (S42, owner 2026-11-12: the PRK as its own PDF): 'transport' (CMR / važtaraštis) or 'prk'.
// The truck counts as printed once every part it needs is opened — bagged: both; bulk: the PRK.
// No part: the whole pack (the truck window's "Print pack").
// Both documents for every truck (owner, 2026-11-12: NCP997//TI227 went to done on its PRK print
// while its CMR was not printed yet — S42 had made a bulk truck's CMR optional).
const PRINT_PARTS = () => ['transport', 'prk'];
function setPrinted(id, { date, what = '', part = null } = {}) {
  date = date || dateOf(id);
  const db    = load(date);
  const order = db.orders.find(o => o.id === id);
  if (!order) return null;
  logHistory(order, 'operator', 'printed', what || 'documents printed');
  if (part) order.printedParts = [...new Set([...(order.printedParts || []), part])];
  if (part && !PRINT_PARTS(order).every(p => order.printedParts.includes(p))) { save(db, date); return order; }
  order.printedAt = new Date().toISOString();
  // Printed after the email (or once a bulk truck's PRK exists): nothing is left — done, without
  // waiting for the terminal's copy of the email.
  const finished = order.state === 'to_print'
    || (order.state === 'submitted' && order.dispatchSent)
    || (order.bulk && order.docs?.PRK?.number && ['gate_pass_ordered', 'submitted', 'drafted'].includes(order.state));
  if (finished) {
    logHistory(order, 'operator', 'state', `${order.state} → done — documents printed`);
    order.state = 'done';
  }
  save(db, date);
  if (finished) {
    try { require('./helmStock').recordDone(order); } catch (err) { console.warn(`HELM stock: ${order.plate} not recorded — ${err.message}`); }
  }
  return order;
}

// `date` (YYYY-MM-DD) addresses an earlier day's order file; default today.
// noPrint: the truck was finished by someone else (loaded on a colleague's PRK) — no Print step.
function setState(id, state, { actor = 'system', detail = '', date, noPrint = false } = {}) {
  if (!STATES.includes(state)) throw new Error(`Unknown order state: ${state}`);
  date = date || dateOf(id);
  const db    = load(date);
  const order = db.orders.find(o => o.id === id);
  if (!order) return null;
  const from = order.state;
  // The Print step (owner, 2026-11-11: Email → Print → Done). Anything that closes a truck by
  // itself — the terminal's copy of the email, KIPIS reporting the PRK loaded — stops at
  // "to_print" until its documents are printed. Only trucks PortSystem drove (it saved the PRK or
  // sent the email) and created since the step exists; the operator's own "Mark done" still closes.
  if (state === 'done' && actor !== 'operator' && !noPrint && needsPrinting(order)) {
    state = 'to_print';
    detail = `${detail ? detail + '; ' : ''}documents to print`;
    if (from === 'to_print') { save(db, date); return order; }
  }
  order.state = state;
  logHistory(order, actor, 'state', `${from} → ${state}${detail ? ' — ' + detail : ''}`);
  save(db, date);
  // The HELM stock ledger follows Done; a failure there must not undo or block the state change.
  if ((state === 'done') !== (from === 'done')) {
    try {
      const helmStock = require('./helmStock');
      if (state === 'done') helmStock.recordDone(order); else helmStock.unrecordDone(order.id);
    } catch (err) { console.warn(`HELM stock: ${order.plate} not recorded — ${err.message}`); }
  }
  return order;
}

// Why the last filing attempt stopped, so the order can go back in line without a click:
//   'transient'  — a KIPIS hiccup before Saugoti; a later round tries again (at most twice)
//   'data'       — something in the order is missing or wrong; fixing the order re-queues it
//   'after-save' — it failed after Saugoti was pressed: a draft may exist, a person looks (Rule 6)
const AUTO_RETRY_LIMIT = 2;
function markFailure(id, kind, { date } = {}) {
  date = date || dateOf(id);
  const db    = load(date);
  const order = db.orders.find(o => o.id === id);
  if (!order) return null;
  order.lastFailure = { kind, at: new Date().toISOString(), autoRetries: order.lastFailure?.autoRetries || 0 };
  save(db, date);
  return order;
}

// Puts a failed order back to `ready` — only one that has no PRK and did not fail after Saugoti.
// auto: counts against AUTO_RETRY_LIMIT; an operator's fix resets the count. Returns the order
// if it was re-queued, else null.
function requeue(id, { actor = 'system', detail = '', auto = false, date } = {}) {
  date = date || dateOf(id);
  const db    = load(date);
  const order = db.orders.find(o => o.id === id);
  if (!order || order.state !== 'failed' || order.docs?.PRK?.number) return null;
  const f = order.lastFailure;
  if (!f || f.kind === 'after-save') return null;
  if (auto && (f.kind !== 'transient' || f.autoRetries >= AUTO_RETRY_LIMIT)) return null;
  f.autoRetries = auto ? f.autoRetries + 1 : 0;
  order.state = 'ready';
  logHistory(order, actor, 'state', `failed → ready${detail ? ' — ' + detail : ''}`);
  save(db, date);
  return order;
}

// Links a KIPIS document to the order. `number` may be null until document capture exists.
function attachDocument(id, { type, number = null, status = 'drafted' }, { actor = 'kipis', date } = {}) {
  date = date || dateOf(id);
  const db    = load(date);
  const order = db.orders.find(o => o.id === id);
  if (!order) return null;
  order.docs[type] = { number, status, at: new Date().toISOString() };
  logHistory(order, actor, 'document', `${type} ${number || '(number not captured)'} — ${status}`);
  save(db, date);
  return order;
}

// A colleague submitted their own PRK for a truck PortSystem had drafted (S41, owner 2026-11-12):
// the order takes their PRK (the dispatch email and print use it) and keeps ours in `ourDraft`,
// for the KIPIS sync to delete. setOurDraftStatus records what became of it.
function supersedeDraft(id, { number, status }, { actor = 'kipis', date } = {}) {
  date = date || dateOf(id);
  const db    = load(date);
  const order = db.orders.find(o => o.id === id);
  if (!order || !order.docs?.PRK?.number || order.docs.PRK.number === number) return null;
  const ours = order.docs.PRK;
  order.ourDraft = { number: ours.number, status: ours.status, at: new Date().toISOString() };
  order.docs.PRK = { number, status, at: new Date().toISOString() };
  logHistory(order, actor, 'document', `PRK ${number} — ${status}: a colleague's PRK for this truck; our draft ${ours.number} is not needed and is deleted`);
  save(db, date);
  return order;
}
function setOurDraftStatus(id, status, { actor = 'kipis', date } = {}) {
  date = date || dateOf(id);
  const db    = load(date);
  const order = db.orders.find(o => o.id === id);
  if (!order || !order.ourDraft) return null;
  order.ourDraft.status = status;
  logHistory(order, actor, 'document', `our draft ${order.ourDraft.number} — ${status}`);
  save(db, date);
  return order;
}

// What a filed order loads from — { owner, source, vessel, lot, grossKg, releaseKey } — so later
// orders can see what is already promised from a release (ROADMAP A7).
function setLoadsFrom(id, loadsFrom, { date } = {}) {
  if (!loadsFrom) return null;
  date = date || dateOf(id);
  const db    = load(date);
  const order = db.orders.find(o => o.id === id);
  if (!order) return null;
  order.loadsFrom = loadsFrom;
  save(db, date);
  return order;
}

// A dispatch email sent for another record of this truck (yesterday's, taken to today), carried
// onto this one so it is not sent twice and the truck stays at its step (KTB031//TO224, 2026-12-02).
function carryDispatchSent(id, info, from, { date } = {}) {
  date = date || dateOf(id);
  const db    = load(date);
  const order = db.orders.find(o => o.id === id);
  if (!order || order.dispatchSent) return order || null;
  order.dispatchSent = info;
  logHistory(order, 'intake', 'dispatch email', `carried from ${from}: sent ${String(info.at || '').slice(0, 16).replace('T', ' ')} UTC to ${(info.to || []).join(', ')} (${String(info.terminal || '').toUpperCase()})`);
  save(db, date);
  return order;
}

// The dispatch email the operator sent from the dashboard (A19) — { at, terminal, to, prk,
// subject } — so it is never sent twice.
function setDispatchSent(id, info, { date } = {}) {
  date = date || dateOf(id);
  const db    = load(date);
  const order = db.orders.find(o => o.id === id);
  if (!order) return null;
  order.dispatchSent = info;
  logHistory(order, 'operator', 'dispatch email', `sent to ${info.to.join(', ')} (${String(info.terminal).toUpperCase()}), PRK ${info.prk}`);
  save(db, date);
  return order;
}

// The PRK whose PDF the automatic fetch has already taken (number only — the PDF stays in memory,
// D10). A restart empties that memory; without this mark every restart fetched them all again.
function setPrkPdfFetched(id, number, { date } = {}) {
  date = date || dateOf(id);
  const db    = load(date);
  const order = db.orders.find(o => o.id === id);
  if (!order) return null;
  order.prkPdfFetched = number;
  save(db, date);
  return order;
}

// What the PDF of a PRK a person filed says (prkFacts.js): kept on the order, once per PRK number.
// A bulk truck's loaded weight is the PRK's gross (bulk has no bags), the same as an operator's
// loaded weight. A bagged truck keeps its email's bags; only an empty gross is filled. A weight
// already on the order that differs is left as it is and noted in the history.
function setPrkFacts(id, number, facts, { date } = {}) {
  date = date || dateOf(id);
  const db    = load(date);
  const order = db.orders.find(o => o.id === id);
  if (!order) return null;
  order.prkFacts = { number, ...facts, at: new Date().toISOString() };
  const kg = facts.grossKg;
  const where = [facts.vessels.join(', '), facts.lots.join(', ')].filter(Boolean).join(', lot ');
  if (!kg) {
    logHistory(order, 'kipis', 'fields', `PRK ${number}: no total gross weight found in its PDF — enter the weight by hand`);
  } else if (order.bulk) {
    const had = Number(order.loadedKg || order.weight) || 0;
    if (!had) {
      order.weight = String(kg);
      order.grossWeight = String(kg);
      order.loadedKg = kg;
      logHistory(order, 'kipis', 'fields', `loaded weight ${kg} kg — from PRK ${number}${where ? ` (${where})` : ''}`);
    } else if (had !== kg) {
      logHistory(order, 'kipis', 'fields', `PRK ${number} says ${kg} kg gross, the order has ${had} kg — not changed`);
    }
  } else if (!(Number(order.grossWeight) > 0)) {
    order.grossWeight = String(kg);
    logHistory(order, 'kipis', 'fields', `gross weight ${kg} kg — from PRK ${number}${where ? ` (${where})` : ''}`);
  } else if (Number(order.grossWeight) !== kg) {
    logHistory(order, 'kipis', 'fields', `PRK ${number} says ${kg} kg gross, the order has ${order.grossWeight} kg — not changed`);
  }
  save(db, date);
  return order;
}

// Gross kg of PortSystem drafts filed against a release and not yet done — today's and
// yesterday's orders (a PRK is for today or tomorrow). Once an order is done its truck is loaded
// and the release list's "left" takes it off itself.
function pendingReleaseKg(releaseKey) {
  if (!releaseKey) return 0;
  let kg = 0;
  for (const date of [daysAgo(0), ...previousDays()]) {
    for (const o of load(date).orders) {
      if (o.state === 'drafted' && o.loadsFrom?.releaseKey === releaseKey) kg += Number(o.loadsFrom.grossKg) || 0;
    }
  }
  return kg;
}

// A local calendar date `days` before today, YYYY-MM-DD (like todayString — not toISOString,
// which is UTC and shifts the day).
function daysAgo(days) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// "Yesterday": every day from the calendar yesterday back to the last working day, newest first —
// [yesterday] Tuesday to Friday, [Sun, Sat, Fri] on a Monday (owner, 2026-11-30: on Monday the
// calendar yesterday was Sunday, Friday's trucks dropped out of the KIPIS sync, and Friday's
// BAU52524 draft was submitted unseen). A weekend day with orders still counts.
function previousDays() {
  const last = workdaysAgo(1), out = [];
  for (let i = 1; i <= 7; i++) { const d = daysAgo(i); out.push(d); if (d <= last) break; }
  return out;
}

// A local calendar date `days` working days (Mon–Fri) before today. The daily cleanup counts in
// these (owner, 2026-11-16): by calendar days a Friday order was "2+ days old" on Monday morning,
// and its unused draft was deleted before the truck's Monday.
function workdaysAgo(days) {
  const d = new Date();
  for (let left = days; left > 0;) {
    d.setDate(d.getDate() - 1);
    if (d.getDay() !== 0 && d.getDay() !== 6) left--;
  }
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Every PRK PortSystem itself saved, from order files between `maxAgeDays` and `minAgeDays` days
// old (0 = today; minAgeDays in working days): number → { date, orderId, plate, state }. Only numbers whose order history says
// PortSystem saved the draft ("PRK draft saved …<number>") — a PRK merely found on the lot (filed
// by a person, e.g. NGU792's 261110-003439-PRK) is recorded on the order too, but is never ours.
// The daily cleanup asks for minAgeDays 2: a PRK is for today or tomorrow, so one whose order is
// two working days old and still a draft was not used (operator, 2026-11-10).
function prkNumbersFiled({ minAgeDays = 0, maxAgeDays = 30 } = {}) {
  const out = new Map();
  let files = [];
  try { files = fs.readdirSync(DATA_DIR).filter(f => /^orders_state_\d{4}-\d{2}-\d{2}\.json$/.test(f)); } catch { return out; }
  const newest = workdaysAgo(minAgeDays), oldest = daysAgo(maxAgeDays);
  for (const f of files) {
    const date = f.slice('orders_state_'.length, -'.json'.length);
    if (date > newest || date < oldest) continue;
    for (const o of load(date).orders) {
      // A record taken to today with its draft (2026-11-24): today's order owns that draft now —
      // it is watched and cleaned up from there, not from the closed record of yesterday.
      if (handedOnDraft(o)) continue;
      const savedByUs = n => n && (o.history || []).some(h => /PRK draft saved/.test(h.detail || '') && (h.detail || '').includes(n));
      // emailed: the truck's dispatch email is known to have gone out — sent from the dashboard,
      // or the terminal's copy closed the order (often after a colleague filed their own PRK).
      const emailed = !!o.dispatchSent || (o.history || []).some(h => h.actor === 'terminal' && /PRK confirmed by terminal@bpa\.lt/.test(h.detail || ''));
      const n = o.docs?.PRK?.number;
      if (savedByUs(n)) out.set(n, { date, orderId: o.id, plate: o.plate, state: o.state, emailed, kipisStatus: o.docs.PRK.status || '' });
      // Our draft for a truck a colleague submitted on their own PRK (S41): the order now carries
      // their PRK; ours is kept here only to be deleted (superseded — never moves the order).
      const s = o.ourDraft?.number;
      if (savedByUs(s)) out.set(s, { date, orderId: o.id, plate: o.plate, state: o.state, emailed, kipisStatus: o.ourDraft.status || '', superseded: true });
    }
  }
  return out;
}

// Creates a record for every row in today's orders Excel that does not have one yet, linking
// the cached source email where available. Lets the store reflect the existing pipeline.
// The Excel holds one row per plate per day, so a plate with any record today (open or closed)
// is already reflected. The cached email is the latest one naming the plate — an updated
// order table — so keying on it re-created a truck the operator had just closed
// (NCB196//LR111, 2026-11-11).
function syncFromExcel() {
  const fp = todayFilePath();
  if (!fs.existsSync(fp)) return 0;
  const wb   = XLSX.readFile(fp);
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]);

  let created = 0;
  for (const r of rows) {
    const plate = r['Plate'];
    if (!plate) continue;
    if (load().orders.some(o => isPlateOf(o, normalizePlate(plate)))) continue;
    const before = load().orders.length;
    const email  = getEmailData(plate) || {};
    ensureOrder({
      plate,
      cargo:       r['Cargo'] || '',
      weight:      r['Weight'] || '',
      grossWeight: r['Gross Weight'] || '',
      bulk:      r['Bulk'] === '1' || r['Bulk'] === 1,
      sender:    r['Sender'] || email.from || '',
      received:  r['Received'] || '',
      messageId: email.messageId || '',
      subject:   email.subject || '',
    });
    if (load().orders.length > before) created++;
  }
  return created;
}

// Queue = still to do; done = closed. Both newest-first.
function queueAndDone(date) {
  const orders = listOrders(date);
  const byNewest = (a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '');
  return {
    queue: orders.filter(o => !CLOSED_STATES.includes(o.state)).sort(byNewest),
    done:  orders.filter(o =>  CLOSED_STATES.includes(o.state)).sort(byNewest),
  };
}

// Emails awaiting human confirmation, grouped one entry per source email.
// Without a date: today's and every later day's orders (S64c — a truck for tomorrow from a new
// sender is confirmed the same way, before its day).
const openDayOrders = date => date ? listOrders(date) : [todayString(), ...futureDays()].flatMap(d => listOrders(d));

function pendingConfirmations(date) {
  const groups = new Map();
  for (const o of openDayOrders(date)) {
    if (o.state !== 'needs_human') continue;
    const key = o.email?.messageId || `no-msg:${o.id}`;
    if (!groups.has(key)) {
      groups.set(key, {
        messageId: o.email?.messageId || '',
        sender:    o.email?.from || '',
        subject:   o.email?.subject || '',
        received:  o.email?.received || '',
        orderIds:  [],
        plates:    [],
        cargo:     o.cargo || '',
        bulk:      !!o.bulk,
      });
    }
    const g = groups.get(key);
    g.orderIds.push(o.id);
    g.plates.push(o.plate);
    if (!g.cargo && o.cargo) g.cargo = o.cargo;
  }
  return [...groups.values()];
}

function approveOrder(id, detail) {
  return setState(id, 'ready', { actor: 'operator', detail: detail || 'confirmed' });
}

function rejectOrder(id, detail) {
  return setState(id, 'cancelled', { actor: 'operator', detail: detail || 'rejected' });
}

// Applies an action to every pending order belonging to one source email.
function applyToMessage(messageId, fn, date) {
  const ids = openDayOrders(date)
    .filter(o => o.state === 'needs_human' && (o.email?.messageId || '') === messageId)
    .map(o => o.id);
  ids.forEach(fn);
  return ids.length;
}

// Same, for every pending order from a sender address.
function applyToSender(sender, fn, date) {
  const s = String(sender || '').toLowerCase();
  const ids = openDayOrders(date)
    .filter(o => o.state === 'needs_human' && String(o.email?.from || '').toLowerCase().includes(s))
    .map(o => o.id);
  ids.forEach(fn);
  return ids.length;
}

// Next order the PRK worker should take: oldest ready, non-bulk. Bulk needs a weight first.
// Can the queue file this order now? A bulk truck only once the operator has entered the weight it
// was loaded with (S9) — a weight typed earlier must not file a PRK before the truck is loaded.
const isFileable = o => o.state === 'ready' && (!o.bulk || !!o.loadedKg);

// What a ready order still lacks for its PRK (Rule 4: never invent data). Checked before KIPIS is
// touched: NDR243 ran a filing twice that could only fail on "Field Weight not found".
function missingForPrk(o) {
  const missing = [];
  if (!String(o.plate || '').trim()) missing.push('plates');
  if (!String(o.cargo || '').trim()) missing.push('cargo');
  if (!o.bulk && !(Number(o.weight) > 0)) missing.push('weight (bags or kg)');
  return missing;
}

// S9: the terminal reported a bulk truck's loaded weight and the operator entered it. It becomes
// the order's net and gross weight (bulk has no bags), and the truck goes back in line for its PRK.
function setLoadedWeight(id, kg, { date } = {}) {
  date = date || dateOf(id);
  const db    = load(date);
  const order = db.orders.find(o => o.id === id);
  if (!order) return null;
  order.weight = String(kg);
  order.grossWeight = String(kg);
  order.loadedKg = kg;
  logHistory(order, 'operator', 'fields', `loaded weight ${kg} kg entered`);
  if (!order.docs?.PRK?.number && ['gate_pass_ordered', 'ready', 'received', 'failed'].includes(order.state)) {
    logHistory(order, 'operator', 'state', `${order.state} → ready — loaded weight known, PRK next`);
    order.state = 'ready';
  }
  save(db, date);
  return order;
}

function nextReadyNonBulk(date) {
  return listOrders(date)
    .filter(isFileable)
    .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''))[0] || null;
}

module.exports = {
  STATES, CLOSED_STATES,
  ensureOrder, listOrders, getOrder, findByPlate, activeOrderForPlate,
  setState, attachDocument, syncFromExcel, queueAndDone, normalizePlate,
  pendingConfirmations, approveOrder, rejectOrder, applyToMessage, applyToSender,
  nextReadyNonBulk, updateOrderFields, setUnloading, changePlate, plateAmendResult, markWeightAmend, weightAmendResult, prkNumbersFiled, supersedeDraft, setOurDraftStatus, setLoadsFrom, pendingReleaseKg, setDispatchSent, carryDispatchSent, setPrkPdfFetched, setPrkFacts,
  markFailure, requeue, AUTO_RETRY_LIMIT, dateOf, daysAgo, setPrinted, isFileable, missingForPrk, setLoadedWeight,
  futureDays, listFuture, workDays, previousDays, isFuture, handedOnDraft, moveToDay, handPrkToTwin,
};
