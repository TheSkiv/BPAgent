require('dotenv').config();
require('./core/logScrub').install();   // before anything can log: no cookies / tokens in the logs
const express       = require('express');
const path          = require('path');
const { openKipis, getPage, probeSession, sessionStatus } = require('./core/browser');
const kipisLoad     = require('../KIPIS_skills/PRK/kipisLoad');
const gmailRoute    = require('./routes/gmailRoute');
const { markDone, isDone } = require('./core/doneTracker');
const { todayString } = require('./core/dateManager');
const { findCargoInText } = require('./core/cargoList');
const { refreshCargo, updateOrderFields, appendOrderRow } = require('./core/ordersExcel');
const { getEmailData, findByMessageId } = require('./core/emailCache');
const { fetchAttachmentBytes, fetchMessage } = require('./core/imapMail');
const orderStore = require('./core/orderStore');
const { confirmSender, blockSender, parseAddress } = require('./core/senders');
const senderCompanies = require('./core/senderCompanies');
const owners      = require('./core/owners');
const lotRegistry = require('./core/lotRegistry');
const { fetchStockRows } = require('./core/stockCache');
const { searchLots, isOurStorage } = require('../KIPIS_skills/PRK/navigateToCargo');
const { withAutomation, operatorActiveWithin, operatorPateiktiAt, assertNotPateikti } = require('../KIPIS_skills/safePage');
const prkPdf   = require('../KIPIS_skills/PRK/prkPdf');
const dispatchEmail = require('./core/dispatchEmail');
const smtpSend = require('./core/smtpSend');
const { DISPATCH_RECIPIENTS, BULK_DISPATCH_RECIPIENTS, DISPATCH_CC } = require('./core/terminals');
const { captureFormState } = require('../KIPIS_skills/PRK/checkPrk');
const prkDelete = require('../KIPIS_skills/PRK/prkDelete');
const { amendDraft } = require('../KIPIS_skills/PRK/navigateToCargo');

// Checked before an order is taken, so a closed KIPIS window never fails a good order.
function kipisOpen() {
  try { return !getPage().isClosed(); } catch { return false; }
}
const KIPIS_CLOSED = 'KIPIS is not open — press Open KIPIS (and enter the MFA code) first. No order was touched.';
const KIPIS_LOGIN  = 'KIPIS is logged out — press Open KIPIS and enter the MFA code. No order was touched.';

// Before every KIPIS job (ROADMAP A9): the window is open AND logged in. Returns the reason it is
// not, or null. A logged-out session stops the job once, before any order is taken.
async function kipisNotReady() {
  if (!kipisOpen()) return KIPIS_CLOSED;
  const { state } = await probeSession();
  if (state === 'login') return KIPIS_LOGIN;
  if (state === 'error') return 'KIPIS did not answer — check the network, then try again. No order was touched.';
  return null;
}

// Keep-alive: the same background request every 10 minutes while nothing else drives KIPIS —
// keeps the session from timing out between trucks, and keeps the dashboard's status current.
setInterval(() => {
  if (isRunning || !kipisOpen()) return;
  probeSession().catch(() => {});
}, 10 * 60 * 1000);

// A PRK someone already filed for this truck (seen on the lot in KIPIS): the order is handled.
function recordExistingPrk(order, plate, existingPrk) {
  if (!order || !orderStore.isFuture(order.id)) markDone(plate);   // the done list is today's (a later day's truck: not)
  if (!order) return;
  const number = (existingPrk.match(/\d{6}-\d{6}-PRK/) || [null])[0];
  const status = (existingPrk.match(/\(([^)]+)\)/) || [null, 'exists'])[1];
  orderStore.attachDocument(order.id, { type: 'PRK', number, status });
  // A Ruošiamas PRK is still a draft — it waits for Pateikti like one this run saved (A11).
  const state = /ruošiamas/i.test(status) ? 'drafted' : 'done';
  orderStore.setState(order.id, state, { actor: 'kipis', detail: `PRK already in KIPIS: ${existingPrk} — not filed again` });
}

// A draft this run saved. It is not done: the operator still checks it and presses Pateikti
// (human-only), then terminal@bpa.lt's dispatch email closes the order (ROADMAP A11).
// markDone still blocks a second RUN PRK on the plate.
function recordSavedDraft(order, plate, result) {
  if (!order || !orderStore.isFuture(order.id)) markDone(plate);
  if (!order) return;
  orderStore.attachDocument(order.id, { type: 'PRK', number: result.prkNumber, status: result.prkStatus || 'Ruošiamas' });
  orderStore.setLoadsFrom(order.id, result.loadsFrom);
  orderStore.setState(order.id, 'drafted', { actor: 'kipis', detail: `PRK draft saved (Saugoti): ${result.prkNumber} — waiting for Pateikti${result.packagingWarning ? ` — ${result.packagingWarning}` : ''}` });
}

// A13: one line per filing attempt, whatever its outcome, in data/prk_filings.jsonl — this is a
// customs workflow, and the order history alone is spread over daily files. Never throws.
const FILING_LOG = path.join(__dirname, '../data/prk_filings.jsonl');
function auditFiling({ order, plate, actor, outcome, result = {}, error = null, retried = false }) {
  const entry = {
    at: new Date().toISOString(), actor, outcome,
    orderId: order?.id || null, plate: plate || order?.plate || null, cargo: order?.cargo || null,
    prk: result.prkNumber || null, prkStatus: result.prkStatus || null,
    existingPrk: result.existingPrk || null,
    lot: result.loadsFrom?.lot || result.lot || null, owner: result.loadsFrom?.owner || null,
    fieldCheck: result.fieldCheck ? (result.fieldCheck.ok ? 'passed' : `failed: ${result.fieldCheck.issues.map(i => i.field).join(', ')}`) : null,
    aiCheck: result.check ? (result.check.skipped ? 'none (read-back only, S52/S71)' : result.check.ok === null ? `unavailable: ${result.check.summary}` : result.check.ok ? 'passed' : `failed: ${result.check.summary}`) : null,
    blocked: result.blocked || null, packagingWarning: result.packagingWarning || null,
    error: error ? String(error.message || error).split('\n')[0] : null, retried,
  };
  try { require('fs').appendFileSync(FILING_LOG, JSON.stringify(entry) + '\n'); }
  catch (err) { console.error('Filing log write failed:', err.message); }
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '../public')));

// A12: once a RECHECK (GET /gmail/emails) has finished, file whatever it made ready.
app.use('/gmail/emails', (req, res, next) => {
  res.on('finish', () => { setTimeout(() => autoRound('after RECHECK', OPERATOR_ACTION_QUIET_MS).catch(err => console.error('Auto round:', err.message)), 1000); });
  next();
});
app.use('/gmail', gmailRoute);
app.use('/dev', require('./routes/devRoute'));
app.post('/incoming/:id/prk-pdf', async (req, res) => {
  const incomingTrucks = require('./core/incomingTrucks');
  try {
    const t = incomingTrucks.get(req.params.id);
    const number = t.kipis?.PRK;
    if (!number) return res.json({ status: 'error', message: 'No PRK number yet.' });
    if (t.prkPdf?.number === number) return res.json({ status: 'ok', truck: t });
    const notReady = await kipisNotReady();
    if (notReady) return res.json({ status: 'error', message: notReady });
    if (!await claimKipisWaiting()) return res.json({ status: 'error', message: KIPIS_BUSY });
    try {
      const page = getPage();
      const pdf = await withAutomation(page, () => prkPdf.fetchPrkPdf(page, number));
      console.log(`Incoming ${t.plates}: PRK ${number} PDF fetched`);
      res.json({ status: 'ok', truck: incomingTrucks.attachPrk(t.id, { number, buffer: pdf.buffer }) });
    } finally {
      isRunning = false;
    }
  } catch (err) {
    res.json({ status: 'error', message: err.message });
  }
});
// ── Incoming trucks in KIPIS (KIPIS_skills/Incoming, owner 2026-12-07: "Playwright should be
// doing it") ─ VZT, then PRK from the submitted VZT, each up to Saugoti; the operator presses
// Pateikti. One call = the truck's next KIPIS action: fill a missing document, or read the status
// of the one waiting for Pateikti (and, once submitted, fill the next). A run that stops keeps its
// reason on the truck and is not retried by the timer (Rule 6: a half-known save must not be
// repeated) — the operator's "Try again" clears it. Every attempt → data/incoming_kipis.jsonl.
const INCOMING_KIPIS_LOG = path.join(__dirname, '../data/incoming_kipis.jsonl');
const INCOMING_STATUS_EVERY_MS = 3 * 60 * 1000;
function incomingKipisNext(t) {
  if (t.done || t.doneByHand || !t.clientEmail || !t.transit) return null;
  for (const doc of t.eu ? ['VZT', 'PRK'] : ['VZT', 'PRK', 'BDK']) {
    if (!t.kipis?.[doc]) return { doc, action: 'fill' };
    if (!/^(Pateiktas|Patvirtintas|Priimtas sprendimas|Atliktas|Užbaigtas)$/i.test(t.kipisStatus?.[doc] || '')) return { doc, action: 'status' };
  }
  return null;
}
async function incomingKipisRun(id, actor) {   // the caller holds the KIPIS lock
  const incoming = require('./core/incomingTrucks');
  const K = require('../KIPIS_skills/Incoming/incomingKipis');
  const page = getPage();
  const log = e => { try { require('fs').appendFileSync(INCOMING_KIPIS_LOG, JSON.stringify({ at: new Date().toISOString(), truck: id, actor, ...e }) + '\n'); } catch { /* never fails the run */ } };
  const done = [];
  for (let guard = 0; guard < 3; guard++) {
    const t = incoming.get(id);
    const next = incomingKipisNext(t);
    if (!next) break;
    const { doc, action } = next;
    if (action === 'status') {
      const st = await withAutomation(page, () => K.status(page, t.kipis[doc]));
      log({ doc, number: t.kipis[doc], status: st });
      incoming.recordKipis(id, { doc, status: st, text: st !== t.kipisStatus?.[doc] ? `${doc} ${t.kipis[doc]}: ${st}` : null });
      if (!K.SUBMITTED.test(st)) { done.push(`${doc} ${t.kipis[doc]} is ${st} — waiting for Pateikti`); break; }
      continue;
    }
    try {
      const r = await withAutomation(page, () => ({ VZT: K.fillVzt, PRK: K.fillPrk, BDK: K.fillBdk })[doc](page, t));
      // Dangerous goods (UN number on the scans): Pavojingas stays unticked (owner, 2026-12-07).
      const warn = [doc === 'VZT' ? `receiver ${t.transit.consignee?.name || '?'} (CMR consignee, from the transit document)` : null,
        doc === 'BDK' ? `LRN ${r.lrn}` : null].filter(Boolean);
      incoming.recordKipis(id, { doc, number: r.number, status: r.status, saved: true,
        text: `${doc} draft saved by PortSystem: ${r.number} (${r.status}) — check it and press Pateikti${warn.length ? ' — ' + warn.join('; ') : ''}` });
      incoming.clearKipisProblem(id);
      log({ doc, outcome: 'saved', number: r.number, status: r.status, warnings: warn });
      console.log(`Incoming ${t.plates}: ${doc} draft ${r.number} saved`);
      done.push(`${doc} ${r.number} saved — check it and press Pateikti`);
      break;   // the operator checks it first
    } catch (err) {
      const reason = err instanceof K.Stop ? err.message : `failed: ${String(err.message).split('\n')[0]}`;
      incoming.kipisProblem(id, `${doc} — ${reason}`);
      log({ doc, outcome: 'stopped', reason });
      console.error(`Incoming ${t.plates}: ${doc} stopped — ${reason}`);
      throw new Error(`${doc}: ${reason}`);
    }
  }
  return done.join('; ') || 'nothing to do in KIPIS';
}
app.post('/incoming/:id/kipis', async (req, res) => {
  const incoming = require('./core/incomingTrucks');
  try {
    const t = incoming.get(req.params.id);
    if (t.kipisProblem) incoming.clearKipisProblem(t.id);   // the operator's "Try again"
    const notReady = await kipisNotReady();
    if (notReady) return res.json({ status: 'error', message: notReady });
    if (!await claimKipisWaiting()) return res.json({ status: 'error', message: KIPIS_BUSY });
    try {
      const message = await incomingKipisRun(t.id, 'dashboard');
      res.json({ status: 'ok', message, truck: incoming.get(t.id) });
    } finally {
      isRunning = false;
    }
  } catch (err) {
    res.json({ status: 'error', message: err.message });
  }
});
// In the shift tick: one KIPIS action for one incoming truck, when the window is free and quiet.
async function incomingKipisTick() {
  const incoming = require('./core/incomingTrucks');
  const now = Date.now();
  const due = incoming.list().filter(t => {
    const next = incomingKipisNext(t);
    if (!next || t.kipisProblem) return false;
    return next.action === 'fill' || !t.kipisCheckedAt || now - Date.parse(t.kipisCheckedAt) >= INCOMING_STATUS_EVERY_MS;
  });
  if (!due.length) return;
  if (await autoBlocked()) return;
  if (!claimKipis()) return;
  try {
    console.log(`Incoming ${due[0].plates}: ${await incomingKipisRun(due[0].id, 'timer')}`);
  } catch (err) {
    console.error('Incoming KIPIS:', err.message);
  } finally {
    isRunning = false;
  }
}
app.use('/incoming', require('./routes/incomingRoute'));

// ── Containers Smeltė → Ro-Ro (KIPIS_skills/Container, owner 2026-12-08) ─────────────────────
// The loading PRK is filled by itself once the PTA is accepted; the PTA's Patvirtinti and the
// unloading PRK run only on the operator's click. Each stops at Saugoti; Pateikti is the
// operator's. A stopped run keeps its reason on the container and is not retried by the timer.
const CONTAINER_KIPIS_LOG = path.join(__dirname, '../data/container_kipis.jsonl');
const containerLog = e => { try { require('fs').appendFileSync(CONTAINER_KIPIS_LOG, JSON.stringify({ at: new Date().toISOString(), ...e }) + '\n'); } catch { /* never fails the run */ } };
// One KIPIS job for a container, with the lock already held.
async function containerKipisRun(id, no, doc, action, actor) {
  const files = require('./core/containerFiles');
  const C = require('../KIPIS_skills/Container/containerKipis');
  const { Stop, status } = require('../KIPIS_skills/Incoming/incomingKipis');
  const page = getPage();
  const f = files.get(id);
  const c = f.containers.find(x => x.no === no);
  if (!c) throw new Error(`No container ${no}.`);
  const name = doc === 'load' ? 'loading PRK' : 'unloading PRK';
  if (action === 'status') {
    const { status: st, ours } = await withAutomation(page, () => C.prkStatusFor(page, c.kipis[doc], no));
    containerLog({ file: id, container: no, doc, number: c.kipis[doc], status: st, ours, actor });
    if (!ours) {
      files.kipisProblem(id, no, doc, `${c.kipis[doc]} does not carry ${no} — wrong PRK number?`);
      throw new Error(`${name} ${c.kipis[doc]} is not ${no}'s PRK (its Konteineriai tab does not name it).`);
    }
    files.recordKipis(id, no, { doc, status: st, text: st !== c.kipisStatus?.[doc] ? `${name} ${c.kipis[doc]}: ${st}` : null });
    return `${name} ${c.kipis[doc]}: ${st}`;
  }
  try {
    const r = await withAutomation(page, () => doc === 'load' ? C.fillLoadPrk(page, c) : C.fillUnloadPrk(page, c, { pallets: c.pallets }));
    files.recordKipis(id, no, { doc, number: r.number, status: r.status,
      text: `${name} draft saved by PortSystem: ${r.number} (${r.status})${r.from ? ` from ${r.from} / ${r.pvz}` : ''} — check it and press Pateikti${r.warnings.length ? ' — ' + r.warnings.join('; ') : ''}` });
    containerLog({ file: id, container: no, doc, outcome: 'saved', number: r.number, status: r.status, warnings: r.warnings, actor });
    console.log(`Container ${no}: ${name} ${r.number} saved`);
    return `${name} ${r.number} saved — check it and press Pateikti`;
  } catch (err) {
    const reason = err instanceof Stop ? err.message : `failed: ${String(err.message).split('\n')[0]}`;
    files.kipisProblem(id, no, doc, reason);
    containerLog({ file: id, container: no, doc, outcome: 'stopped', reason, actor });
    throw new Error(`${name}: ${reason}`);
  }
}
async function withKipisLock(res, fn) {
  try {
    const notReady = await kipisNotReady();
    if (notReady) return res.json({ status: 'error', message: notReady });
    if (!await claimKipisWaiting()) return res.json({ status: 'error', message: KIPIS_BUSY });
    try { res.json({ status: 'ok', ...(await fn()) }); }
    finally { isRunning = false; }
  } catch (err) { res.json({ status: 'error', message: err.message }); }
}
// The Title Page's BDK numbers: PTA → Susiję dokumentai → BDK → Kroviniai, read-only (operator's click).
// "Track this BL": Playwright opens the carrier's tracking page in a tab of PortSystem's browser,
// pastes the BL and reads the ETA (owner, 2026-12-08). Only the BL number goes to the carrier.
app.post('/containers/:id/eta', (req, res) => withKipisLock(res, async () => {
  const files = require('./core/containerFiles');
  const f = files.get(req.params.id);
  try {
    const r = await require('./core/carrierEta').readEta(getPage().context(), f.carrier, f.bl);
    containerLog({ file: f.id, outcome: 'eta read', carrier: f.carrier, ...r, actor: 'dashboard' });
    const file = files.recordEta(f.id, r);
    return { file, message: r.arrived ? `Discharged at Klaipėda ${r.arrived}` : `ETA ${r.eta}${r.vessel ? ` (${r.vessel})` : ''}` };
  } catch (err) {
    containerLog({ file: f.id, outcome: 'eta stopped', carrier: f.carrier, reason: err.message, actor: 'dashboard' });
    return { file: files.recordEta(f.id, { error: err.message }), message: `ETA not read: ${err.message}`, etaFailed: true };
  }
}));
// The Title Page's BDK numbers, read with the PTA (owner, 2026-12-08: no button of their own):
// PTA → Susiję dokumentai → BDK → Kroviniai, read-only. Returns a line for the operator's message.
async function readContainerBdk(page, id, pta) {
  const files = require('./core/containerFiles');
  const C = require('../KIPIS_skills/Container/containerKipis');
  const f = files.get(id);
  if (f.containers.every(c => c.bdkRef)) return '';
  try {
    const r = await withAutomation(page, () => C.readBdkRefs(page, pta, f.containers.map(c => c.no)));
    containerLog({ file: id, pta, outcome: 'bdk read', bdk: r.bdk, refs: r.refs, missing: r.missing, sample: r.sample, dump: r.dump, actor: 'dashboard' });
    files.recordBdkRefs(id, r);
    return r.missing.length ? ` BDK ${r.bdk}: no line for ${r.missing.join(', ')} — type those by hand.` : ` BDK numbers read from ${r.bdk}.`;
  } catch (err) {
    containerLog({ file: id, pta, outcome: 'bdk stopped', reason: err.message, actor: 'dashboard' });
    return ` BDK numbers not read (${err.message}) — type them by hand.`;
  }
}
// The operator's click: accept the PTA in KIPIS (Patvirtinti — RULES.md Rule 1a), fetch its print,
// and read the containers' BDK numbers.
app.post('/containers/:id/pta/:number/accept', (req, res) => withKipisLock(res, async () => {
  const files = require('./core/containerFiles');
  const C = require('../KIPIS_skills/Container/containerKipis');
  const { id, number } = req.params;
  const f = files.get(id);
  const p = f.ptas.find(x => x.number === number);
  if (!p) throw new Error(`No PTA ${number} on this file.`);
  const page = getPage();
  if (!p.accepted) {
    try {
      const r = await withAutomation(page, () => C.acceptPta(page, number));
      containerLog({ file: id, pta: number, outcome: 'accepted', rows: r.rows, actor: 'dashboard' });
      files.ptaAccepted(id, number, { text: `PTA ${number} accepted in KIPIS (Patvirtinti, ${r.rows} row(s)) on your click` });
    } catch (err) {
      containerLog({ file: id, pta: number, outcome: 'stopped', reason: err.message, actor: 'dashboard' });
      files.ptaProblem(id, number, `accept stopped: ${err.message}`);
      throw err;
    }
  }
  let message = `PTA ${number} accepted.`;
  try {
    const pdf = await withAutomation(page, () => C.ptaPdf(page, number));
    files.ptaAccepted(id, number, { pdf, text: `PTA ${number} print saved` });
  } catch (err) {
    files.ptaProblem(id, number, `print not fetched: ${err.message}`);
    message += ` The print was not fetched (${err.message}) — add it with "Add file".`;
  }
  message += await readContainerBdk(page, id, number);
  return { message, file: files.get(id) };
}));
// Loading PRK now / Try again / read the status; and the Unloading PRK button.
app.post('/containers/:id/kipis/:no/:doc', (req, res) => withKipisLock(res, async () => {
  const files = require('./core/containerFiles');
  const { id, no, doc } = req.params;
  if (!['load', 'unload'].includes(doc)) throw new Error('doc must be load or unload');
  files.clearKipisProblem(id, no, doc);
  const c = files.get(id).containers.find(x => x.no === no);
  const action = c?.kipis?.[doc] ? 'status' : 'fill';
  // A container moved by hand past "Loading PRK — Pateikti" counts as submitted (owner, 2026-12-08).
  const pastLoad = ['customs', 'roro', 'cmr', 'unloadPrk', 'unloadSubmit', 'dispatch', 'done'].includes(c?.next?.stage);
  if (action === 'fill' && doc === 'unload' && !pastLoad && !files.SUBMITTED_RE.test(c?.kipisStatus?.load || '')) throw new Error('The loading PRK is not submitted yet.');
  if (action === 'fill' && doc === 'unload' && !c?.kipis?.load) throw new Error('Type the loading PRK number in the container\'s row first: the Unloading PRK is found from it.');
  const message = await containerKipisRun(id, no, doc, action, 'dashboard');
  return { message, file: files.get(id) };
}));
app.post('/containers/:id/prk-pdf/:no', (req, res) => withKipisLock(res, async () => {
  const files = require('./core/containerFiles');
  const c = files.get(req.params.id).containers.find(x => x.no === req.params.no);
  const number = c?.kipis?.unload;
  if (!number) throw new Error('No unloading PRK yet.');
  if (c.prkPdf?.number === number) return { file: files.get(req.params.id) };
  const page = getPage();
  const pdf = await withAutomation(page, () => prkPdf.fetchPrkPdf(page, number));
  return { file: files.attachPrk(req.params.id, c.no, { number, buffer: pdf.buffer }) };
}));
// In the shift tick: one container KIPIS job (fill a loading PRK, or read a draft's status every 3
// minutes). The ETA comes from the carrier's Arrival Notice email (core/carrierEta.js), not a website.
async function containerTick() {
  const files = require('./core/containerFiles');
  const now = Date.now();
  const due = files.kipisDue().filter(d => d.action === 'fill' || !d.checkedAt || now - Date.parse(d.checkedAt) >= INCOMING_STATUS_EVERY_MS);
  if (!due.length) return;
  if (await autoBlocked()) return;
  if (!claimKipis()) return;
  try {
    console.log(`Container ${due[0].no}: ${await containerKipisRun(due[0].id, due[0].no, due[0].doc, due[0].action, 'timer')}`);
  } catch (err) {
    console.error('Container KIPIS:', err.message);
  } finally {
    isRunning = false;
  }
}
app.use('/containers', require('./routes/containerRoute'));

let isRunning = false;
const KIPIS_BUSY = 'Another KIPIS job is running — try again in a moment.';
// Every job takes the lock here, right before it drives KIPIS: the earlier `isRunning` checks sit
// before an await (the session probe, up to 20 s), and two jobs that both passed one used to drive
// the same window at once (the mail timer's round and the shift tick).
function claimKipis() {
  if (isRunning) return false;
  isRunning = true;
  return true;
}
// S68: for someone waiting at the dashboard — waits up to maxMs for the running KIPIS job (a sync,
// a filing) to finish, then claims. The Email preview gave "Another KIPIS job is running" at once.
async function claimKipisWaiting(maxMs = 90 * 1000) {
  const until = Date.now() + maxMs;
  while (isRunning && Date.now() < until) await new Promise(r => setTimeout(r, 500));
  return claimKipis();
}

// KIPIS session for the dashboard: 'main' | 'login' | 'closed' | 'error', and since when.
// Re-probes when the last answer is over 2 minutes old and no job is running.
app.get('/kipis/status', async (req, res) => {
  const s = sessionStatus();
  if (!isRunning && (!s.at || Date.now() - Date.parse(s.at) > 2 * 60 * 1000)) {
    return res.json(await probeSession().catch(() => sessionStatus()));
  }
  res.json(s);
});

// One login at a time: the button and the automatic opening share it (two at once would both
// type into the same login page).
let kipisOpening = null;
function openKipisOnce() {
  if (!kipisOpening) kipisOpening = openKipis().finally(() => { kipisOpening = null; });
  return kipisOpening;
}

app.post('/open-kipis', async (req, res) => {
  console.log('Received request: open-kipis');
  try {
    await openKipisOnce();
    res.json({ status: 'ok' });
  } catch (err) {
    console.error('open-kipis failed:', err.message);
    res.json({ status: 'error', message: err.message });
  }
});

app.post('/run-prk', async (req, res) => {
  // id (S64c): the card's own order — a truck of a later day is filed as itself, not as today's
  // truck with that plate.
  const byId = req.body?.id ? orderStore.getOrder(String(req.body.id)) : null;
  const value = byId ? byId.plate : req.body?.value;

  if (!value) {
    return res.json({ status: 'error', message: 'Missing plate value' });
  }

  if (isRunning) {
    return res.json({ status: 'error', message: 'Already running. Wait for current job to finish.' });
  }

  if (byId?.docs?.PRK?.number) return res.json({ status: 'error', message: `${byId.plate} already has PRK ${byId.docs.PRK.number}` });
  if (!(byId && orderStore.isFuture(byId.id)) && isDone(value)) {
    return res.json({ status: 'error', message: 'Plate already filed (marked done). Unmark it first to re-run.' });
  }

  const notReady = await kipisNotReady();
  if (notReady) return res.json({ status: 'error', message: notReady });

  console.log(`Received request: run-prk | ${value}`);
  // S71: RUN PRK files through fileOrder, like auto-filing — same data gate, PRK-list check, retry
  // and failure record. A plate with no open order on the desk is not filed: nothing could record it.
  orderStore.syncFromExcel();
  const tracked = byId || orderStore.activeOrderForPlate(value);
  if (!tracked) return res.json({ status: 'error', message: `${value} has no open truck on the desk — check the mail (RECHECK) or the plate` });
  if (!claimKipis()) return res.json({ status: 'error', message: KIPIS_BUSY });

  try {
    const r = await fileOrder(tracked, 'RUN PRK', { listed: await prkListForFiling(true, 'RUN PRK') });
    if (r.outcome === 'failed') return res.json({ status: 'error', message: r.message });
    res.json({ status: 'ok', submitted: r.outcome === 'saved', prkNumber: r.prkNumber || null, blocked: r.outcome === 'blocked' ? r.message : null, existingPrk: r.existingPrk || null, needsLotOwners: !!r.needsLotOwners });
  } catch (err) {
    console.error('run-prk failed:', err.message);
    res.json({ status: 'error', message: err.message });
  } finally {
    isRunning = false;
  }
});

// Reads the KIPIS PRK list (read-only) and reports which drafts Rule 7 would allow deleting.
// Auto-escalates past KIPIS's own row cap so the read is never silently truncated.
app.post('/prk/export', async (req, res) => {
  if (isRunning) return res.json({ status: 'error', message: 'Already running. Wait for the current job.' });
  if (!claimKipis()) return res.json({ status: 'error', message: KIPIS_BUSY });
  try {
    const { readFullPrkList } = require('../KIPIS_skills/PRK/exportPrkList');
    const { findDeletable }   = require('../KIPIS_skills/PRK/prkLedger');
    const limit = req.body?.limit || 500;
    const statuses = Array.isArray(req.body?.statuses) ? req.body.statuses : null;   // e.g. ["Ruošiamas"]

    const dateFrom = String(req.body?.dateFrom || ''), dateTo = String(req.body?.dateTo || '');   // submission date, YYYY-MM-DD
    const { docs, drafts, headers, headRowCount, rawRowCount, limitUsed } = await withAutomation(getPage(), () => readFullPrkList({ limit, statuses, dateFrom, dateTo }));

    orderStore.syncFromExcel();
    const checked = findDeletable(drafts, {
      ourEmployee: process.env.KIPIS_EMPLOYEE || '',
      today: todayString(),
      orders: orderStore.listOrders(),
    });

    res.json({
      status: 'ok', headers, headRowCount, rawRowCount, limitUsed,
      total: docs.length,
      docs: docs.map(d => ({ number: d.number, status: d.status, plate: d.plate, employee: d.employee, created: d.created })),
      drafts: drafts.map(d => ({ number: d.number, status: d.status, plate: d.plate, employee: d.employee, created: d.created })),
      deletable: checked.filter(d => d.deletable),
      blocked:   checked.filter(d => !d.deletable),
    });
  } catch (err) {
    console.error('prk/export failed:', err.message);
    res.json({ status: 'error', message: err.message });
  } finally {
    isRunning = false;
  }
});

app.get('/pipeline', (req, res) => {
  try {
    orderStore.syncFromExcel();
    const { queue, done } = orderStore.queueAndDone();
    // Yesterday's open trucks (src/core/staleTrucks.js, owner 2026-11-20): one with a PRK or to
    // print whose email / gate pass names today stays on today's desk (carried); every other one
    // is listed apart, for the dashboard's "From yesterday" tab — not closed, its buttons work.
    const { carried, leftover } = require('./core/staleTrucks').splitYesterday();
    // A done truck stays done, even while its PRK has not loaded yet (owner, 2026-11-12: the
    // "waiting for the truck to load" rows of S32 were done trucks with nothing to act on) — the
    // Truck log and the truck window show the PRK status.
    const shape = o => ({
      id:     o.id,
      plate:  o.plate,
      cargo:  o.cargo,
      weight: o.weight,
      grossWeight: o.grossWeight,
      bulk:   o.bulk,
      state:  o.state,
      docs:   o.docs,
      dispatchSent: o.dispatchSent || null,
      printedAt: o.printedAt || null,
      printedParts: o.printedParts || [],
      loadedKg: o.loadedKg || null,
      fromKipis: o.email?.from === 'KIPIS',
      createdAt: o.createdAt || '',
      lastFailure: o.lastFailure || null,
      plateAmend: o.plateAmend || null,   // S59: a PRK draft waiting for / failing its plate correction
      weightAmend: o.weightAmend || null, // S62: the same for a corrected weight
      carried: orderStore.previousDays().includes(orderStore.dateOf(o.id)),
      forToday: o.forToday || '',
      vessel: o.loadsFrom?.vessel || '',
      // The last thing that happened to the order — the dashboard shows it as the reason a truck
      // stopped (e.g. "not saved — lot choice — owner not confirmed …").
      note: (o.history || []).slice(-1)[0]?.detail || '',
      sender: o.email?.from || '',
      company: senderCompanies.deriveCompany(o.email?.from || ''),
      subject: o.email?.subject || '',
      messageId: o.email?.messageId || '',
      received: o.email?.received || '',
      updatedAt: o.updatedAt,
      // How many transport documents the print opens (one tab each): the CMR, else the email's
      // PDF važtaraščiai. Only for trucks that can reach printing (a PRK, or to print).
      transportDocs: (o.docs?.PRK?.number || o.state === 'to_print') ? transportDocCount(o) : 0,
    });
    // S64c: trucks of a later day, for the Tomorrow tab — real orders, every button working.
    const later = orderStore.listFuture().filter(o => o.state !== 'needs_human' || o.docs?.PRK)
      .map(o => ({ ...shape(o), forDay: orderStore.dateOf(o.id) }));
    res.json({ queue: [...queue, ...carried].map(shape), done: done.map(shape), yesterday: leftover.map(shape), later });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Assigns a company label to a sender's email address for future display (used when the
// domain/display-name heuristic can't establish one, e.g. a personal Gmail account).
app.post('/sender-company', (req, res) => {
  const { sender, company } = req.body;
  if (!sender || !company) return res.status(400).json({ error: 'Missing sender or company' });
  senderCompanies.setCompany(sender, company);
  res.json({ status: 'ok' });
});

// Emails that look like loading orders but whose sender is not human-confirmed yet.
app.get('/confirmations', (req, res) => {
  try {
    orderStore.syncFromExcel();
    res.json({ pending: orderStore.pendingConfirmations() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// action: 'always' (trust sender from now on) | 'once' (this email only) | 'cancel_once'
// (ignore this email only, sender stays unconfirmed) | 'never' (block sender)
app.post('/confirmations/decide', async (req, res) => {
  const { action, messageId, sender } = req.body;
  if (!action) return res.status(400).json({ error: 'Missing action' });

  try {
    let affected = 0;
    if (action === 'always') {
      if (!sender) return res.status(400).json({ error: 'Missing sender' });
      await confirmSender(sender);
      affected = orderStore.applyToSender(parseAddress(sender), id => orderStore.approveOrder(id, 'sender confirmed'));
    } else if (action === 'once') {
      if (!messageId) return res.status(400).json({ error: 'Missing messageId' });
      affected = orderStore.applyToMessage(messageId, id => orderStore.approveOrder(id, 'confirmed once'));
    } else if (action === 'cancel_once') {
      if (!messageId) return res.status(400).json({ error: 'Missing messageId' });
      affected = orderStore.applyToMessage(messageId, id => orderStore.rejectOrder(id, 'cancelled once'));
    } else if (action === 'never') {
      if (!sender) return res.status(400).json({ error: 'Missing sender' });
      await blockSender(sender);
      affected = orderStore.applyToSender(parseAddress(sender), id => orderStore.rejectOrder(id, 'sender blocked'));
    } else {
      return res.status(400).json({ error: `Unknown action: ${action}` });
    }
    console.log(`Confirmation "${action}" → ${affected} order(s) updated`);
    res.json({ status: 'ok', action, affected });
  } catch (err) {
    console.error('confirmation failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Takes the next ready NON-bulk order and files its PRK. One at a time, oldest first.
app.post('/queue/process-next', async (req, res) => {
  if (isRunning) return res.json({ status: 'error', message: 'Already running. Wait for the current job.' });
  const notReady = await kipisNotReady();
  if (notReady) return res.json({ status: 'error', message: notReady });

  orderStore.syncFromExcel();
  const next = orderStore.nextReadyNonBulk() || orderStore.futureDays().map(d => orderStore.nextReadyNonBulk(d)).find(Boolean);
  if (!next) return res.json({ status: 'empty', message: 'No ready non-bulk orders in the queue.' });

  if (!claimKipis()) return res.json({ status: 'error', message: KIPIS_BUSY });
  try {
    const r = await fileOrder(next, 'queue worker', { listed: await prkListForFiling(true, 'Next truck') });
    if (r.outcome === 'failed') return res.json({ status: 'error', order: next.id, plate: next.plate, message: r.message });
    res.json({ status: 'ok', order: next.id, plate: next.plate, submitted: r.outcome === 'saved', prkNumber: r.prkNumber || null, blocked: r.outcome === 'blocked' ? r.message : null, existingPrk: r.existingPrk || null, needsLotOwners: !!r.needsLotOwners });
  } finally {
    isRunning = false;
  }
});

// Files one order end to end and records the outcome on it. The caller holds isRunning.
// outcome: 'saved' (draft saved, waiting for Pateikti) | 'existing' (already filed in KIPIS) |
// 'blocked' (stopped before Saugoti, e.g. lot owners to confirm) | 'failed' (error) | 'dry'.
// A10: a transient KIPIS hiccup (timeout, "Užklausa negalioja", a page re-render mid-step) gets
// one retry — but only if Saugoti was never pressed (a draft may exist; Rule 6) and KIPIS is
// still logged in. Each run starts from the KIPIS home page, which also clears the half-filled
// form and any open dialog the failed one left. Data problems (no lot, no weight, plate not in
// the orders) are not retried: they fail with the reason for the operator.
const TRANSIENT_ERROR = /timeout|timed out|net::ERR_|Užklausa negalioja|Execution context was destroyed|frame was detached|navigation .*interrupted/i;
function retryable(err) {
  return !err.saveClicked && TRANSIENT_ERROR.test(err.message || '');
}

// Every filing route goes through here (S71: RUN PRK and Next truck used to skip some checks).
// listed: KIPIS's PRK list for the A5 check (see prkListForFiling); [] leaves it to the lot check.
async function fileOrder(order, actor, { listed = [] } = {}) {
  const run = {};   // what the attempt saw, for the filing log (A13)
  const r = await fileOrderOnce(order, actor, run, listed);
  auditFiling({ order, actor, outcome: r.outcome, result: run.result || {}, error: run.error || null, retried: !!run.retried });
  return r;
}

// The PRK list a filing checks first (A5). urgent (S50): someone is waiting — a list read in the
// last 5 minutes, else none; the filing's own lot check (Rule 6) is then the guard.
async function prkListForFiling(urgent, label) {
  if (urgent) {
    const fresh = lastListed.listed && Date.now() - lastListed.at < URGENT_LIST_MS;
    console.log(`${label}: ${fresh ? `PRK list from ${Math.round((Date.now() - lastListed.at) / 1000)} s ago` : 'PRK list not read (operator waiting)'} — the lot check guards against a second PRK`);
    return fresh ? lastListed.listed : [];
  }
  try {
    return await readPrkList(getPage());
  } catch (err) {
    // Without the list, the lot check (Rule 6) still runs on every order; say so and go on.
    console.warn(`${label}: could not read the KIPIS PRK list (${err.message}) — relying on the lot check`);
    return [];
  }
}

async function fileOrderOnce(order, actor, run, listed) {
  const missing = orderStore.missingForPrk(order);
  if (missing.length) {
    const message = `not filed — the order has no ${missing.join(', ')}; fill it in and it files by itself (KIPIS not touched)`;
    run.result = { blocked: message };
    orderStore.setState(order.id, 'failed', { actor: 'system', detail: message });
    orderStore.markFailure(order.id, 'data');
    return { id: order.id, plate: order.plate, cargo: order.cargo, outcome: 'blocked', message };
  }
  const base = { id: order.id, plate: order.plate, cargo: order.cargo };
  const hit = listedPrkFor(order, listed);
  if (hit) {
    const existingPrk = `${hit.number} (${hit.status})`;
    console.log(`${actor}: ${order.plate} already has ${existingPrk} in KIPIS's PRK list — not filing another`);
    recordExistingPrk(order, order.plate, existingPrk);
    run.result = { existingPrk: `${existingPrk} — from the KIPIS PRK list` };
    return { ...base, outcome: 'existing', existingPrk };
  }
  orderStore.setState(order.id, 'filing', { actor: 'kipis', detail: actor });
  console.log(`Queue: processing ${order.id} | ${order.plate}`);
  try {
    let result;
    try {
      result = await kipisLoad.run({ plate: order.plate, order });
    } catch (err) {
      if (!retryable(err)) throw err;
      const notReady = await kipisNotReady();
      if (notReady) throw err;
      console.warn(`Queue: ${order.id} hit a transient error (${err.message.split('\n')[0]}) — retrying once from the KIPIS home page`);
      orderStore.setState(order.id, 'filing', { actor: 'kipis', detail: `retry after: ${err.message.split('\n')[0]}` });
      run.retried = true;
      result = await kipisLoad.run({ plate: order.plate, order });
    }
    run.result = result;
    if (result.submitted) {
      recordSavedDraft(order, order.plate, result);
      return { ...base, outcome: 'saved', prkNumber: result.prkNumber };
    }
    if (result.existingPrk) {
      recordExistingPrk(order, order.plate, result.existingPrk);
      return { ...base, outcome: 'existing', existingPrk: result.existingPrk };
    }
    if (result.blocked) {
      orderStore.setState(order.id, 'failed', { actor: 'kipis', detail: `not saved — ${result.blocked}${result.formOpen ? '; form left open in KIPIS for review' : ' (no KIPIS form was opened)'}` });
      orderStore.markFailure(order.id, 'data');
      return { ...base, outcome: 'blocked', message: result.blocked, needsLotOwners: !!result.needsLotOwners };
    }
    orderStore.setState(order.id, 'drafted', { actor: 'kipis', detail: 'filled, not saved (dry run)' });
    return { ...base, outcome: 'dry' };
  } catch (err) {
    run.error = err;
    orderStore.setState(order.id, 'failed', { actor: 'kipis', detail: err.message });
    orderStore.markFailure(order.id, err.saveClicked ? 'after-save' : TRANSIENT_ERROR.test(err.message || '') ? 'transient' : 'data');
    console.error(`Queue: ${order.id} failed —`, err.message);
    return { ...base, outcome: 'failed', message: err.message };
  }
}

// ── A8: file every ready order in one go ─────────────────────────────────────
// Oldest first, non-bulk (bulk needs a weight first). Continues past an order that fails or is
// blocked; stops the whole batch only when KIPIS itself is gone (logged out / closed), so one
// expired session never fails a row of good orders. Each order is tried once per batch.
// urgent (S50, owner 2026-11-12: "when a user is waiting for a result it needs to be QUICK"): a
// round the operator started from the dashboard does not read KIPIS's PRK list first (two list
// searches, ~15 s before the form even opened). It uses a list read in the last 5 minutes if there
// is one; otherwise the filing's own lot check (Rule 6: a recent document for this plate on any lot
// of the cargo) is the guard against a second PRK.
const URGENT_LIST_MS = 5 * 60 * 1000;
async function fileAllReady(actor, { urgent = false } = {}) {
  const summary = { saved: [], existing: [], blocked: [], failed: [], dry: [], stoppedBecause: null };
  orderStore.syncFromExcel();
  const tried = new Set();
  let listed = null;   // A5: the PRKs KIPIS already has for the last 2 days, read once per batch
  for (;;) {
    // S64c: trucks of a later day are filed too, after today's.
    const next = [...orderStore.listOrders(), ...orderStore.listFuture()]
      .filter(o => orderStore.isFileable(o) && !tried.has(o.id))
      .sort((a, b) => orderStore.isFuture(a.id) - orderStore.isFuture(b.id) || (a.createdAt || '').localeCompare(b.createdAt || ''))[0];
    if (!next) break;
    if (orderStore.missingForPrk(next).length) {
      tried.add(next.id);
      summary.blocked.push(await fileOrder(next, actor));
      continue;
    }
    const notReady = await kipisNotReady();
    if (notReady) { summary.stoppedBecause = notReady; break; }
    tried.add(next.id);
    if (!listed) listed = await prkListForFiling(urgent, 'Batch');
    const r = await fileOrder(next, actor, { listed });
    summary[r.outcome].push(r);
  }
  const counts = Object.entries(summary).filter(([k, v]) => Array.isArray(v) && v.length).map(([k, v]) => `${v.length} ${k}`).join(', ');
  console.log(`Batch (${actor}): ${counts || 'nothing to file'}${summary.stoppedBecause ? ` — stopped: ${summary.stoppedBecause}` : ''}`);
  return summary;
}

// A5: a PRK in KIPIS's list for this order's plate (the list's transport column may carry several
// trucks, so "contains"). A PRK already recorded on another order of the same plate is that
// trip's (a same-day second trip), not this one's.
// Rule 6 (operator, 2026-11-11): a PRK from an earlier day than the order that is already finished
// or annulled is the truck's earlier trip — it loaded and left, and this order is a new one
// (MOB272//PS118, ordered again at 10:04, was matched to yesterday's Užbaigtas PRK and closed
// without a PRK).
const PRK_OVER = /^(atliktas|u[žz]baigtas|anuliuotas)/i;
function listedPrkFor(order, listed) {
  const key = orderStore.normalizePlate(order.plate);
  if (!key) return null;
  const orderDay = orderStore.dateOf(order.id) || todayString();
  const otherTrips = new Set(orderStore.workDays().flatMap(d => orderStore.listOrders(d))
    // A record of yesterday taken to today is this same trip: its draft belongs to today's order.
    .filter(o => o.id !== order.id && o.plateNorm === key && o.docs?.PRK?.number
      && !orderStore.handedOnDraft(o))
    .map(o => o.docs.PRK.number));
  // A trip of the same plate already done with no PRK number on it (the terminal's email confirmed
  // it) owns a finished PRK in the list. KTU519//FD377, 2026-11-24: its second order of the day
  // took the morning's Užbaigtas 261124-000553-PRK and was marked done without loading.
  const doneBlind = orderStore.listOrders(orderDay)
    .filter(o => o.id !== order.id && o.plateNorm === key && o.state === 'done' && !o.docs?.PRK?.number).length;
  const over = d => PRK_OVER.test(String(d.status || '').trim());
  const mine = listed.filter(d => d.plateNorm.includes(key) && !otherTrips.has(d.number) && !(d.created < orderDay && over(d))
    && !/i[šs]trint/i.test(String(d.status || '')));   // a deleted draft is nobody's PRK
  const finished = mine.filter(over);
  const theirs = doneBlind && finished.length <= doneBlind ? new Set(finished.map(d => d.number)) : new Set();
  return mine.find(d => !theirs.has(d.number)) || null;
}

// ── A12: filing without a click ──────────────────────────────────────────────
// Mail intake stays manual (RECHECK, D1); filing runs by itself: right after each RECHECK, and
// every minute during the shift (08:00–18:00, shiftTick) for anything that became ready in between
// (e.g. a sender the operator confirmed). Skips quietly when there is nothing ready, when another
// KIPIS job is running (the next tick catches up) or when KIPIS is not logged in.
const AUTO_FILE_HOURS = [8, 18];
// Automatic jobs wait while the operator works in KIPIS. Was 3 min; NUF146//MI890 waited that long
// after its weight was entered, again after every click (owner, 2026-11-12: "far too long").
const OPERATOR_QUIET_MS = 60 * 1000;
// A round the operator started from the dashboard (weight entered, order fixed, Check mail) is
// asked for: it waits only as long as after a Pateikti.
const OPERATOR_ACTION_QUIET_MS = 30 * 1000;
let lastAutoFile = null;

// An automatic job may drive the KIPIS window only when nothing else does, KIPIS is logged in,
// and the operator has not clicked or typed in that window for a few minutes (it would pull the
// page away from a draft being checked). Returns the reason to skip, or null.
async function autoBlocked(quietMs = OPERATOR_QUIET_MS) {
  if (isRunning) return 'another KIPIS job is running';
  const notReady = await kipisNotReady();
  if (notReady) return notReady;
  if (await operatorActiveWithin(getPage(), quietMs)) return 'you are working in the KIPIS window — next round';
  return null;
}

async function autoFile(reason, quietMs) {
  if (isRunning) return;
  orderStore.syncFromExcel();   // RECHECK writes new orders to today's Excel first
  const ready = [...orderStore.listOrders(), ...orderStore.listFuture()].some(orderStore.isFileable);
  if (!ready) return;
  const blocked = await autoBlocked(quietMs);
  if (blocked) {
    lastAutoFile = { at: new Date().toISOString(), reason, skipped: blocked };
    return;
  }
  if (!claimKipis()) return;
  try {
    // A round the operator started (OPERATOR_ACTION_QUIET_MS) is someone waiting: urgent (S50).
    const s = await fileAllReady(`auto-filing (${reason})`, { urgent: quietMs === OPERATOR_ACTION_QUIET_MS });
    lastAutoFile = { at: new Date().toISOString(), reason, ...s };
  } catch (err) {
    lastAutoFile = { at: new Date().toISOString(), reason, error: err.message };
    console.error('Auto-filing failed:', err.message);
  } finally {
    isRunning = false;
  }
}

// A18's Pateikti watch is part of the KIPIS sync since S43 (owner, 2026-11-12: one KIPIS check
// on the dashboard, not two) — see syncWithKipis.

// ── The desk matches KIPIS (owner, 2026-11-11) ───────────────────────────────
// "If KIPIS has more PRKs, the dashboard should have the same number of trucks." Every 5 minutes
// in the shift, and a minute after the operator presses Pateikti (S43 — it took over the Pateikti watch) (and on the dashboard's button) the top 50 of KIPIS's PRK list are read
// (read-only; the 2-day read is the daily cleanup's — see readPrkList) and the desk follows it:
//   - a PRK on one of our trucks: its status is kept current; loaded (Atliktas/Užbaigtas) → done;
//   - an open truck loaded on a PRK a person made (MTE728 on 261111-000640, 2026-11-11) → done;
//     a person's open PRK for an open truck of ours without one → recorded on it;
//   - a PRK for a truck PortSystem has no email for is left alone — no truck is made from it
//     (owner, 2026-11-12: "we don't pull PRKs from KIPIS if we don't have a matching email").
// Only road transport counts — internal moves into a storage place are not trucks.
const KIPIS_SYNC_EVERY_MS = 5 * 60 * 1000;   // S43: every 5 min (was 10), as the Pateikti watch it replaces
let lastKipisSync = null;
let lastKipisSyncRun = 0;   // the first shift tick after a start syncs, so stale PRK statuses never linger
const kipisSync = require('./core/kipisSync');
const { applyKipisList } = kipisSync;

// One read of KIPIS's PRK list serves for
// LIST_FRESH_MS (owner, 2026-11-12: "what is he checking a million times before a bulk PRK?").
// An automatic round re-read it seconds after the filing check had read it; now the filing check
// and the automatic sync share it. Not after your Pateikti, not on the dashboard's button —
// those always read fresh. Must be called with isRunning held.
// What is read (owner, 2026-11-13): the list as KIPIS opens it, top 50 rows, no filters — a PRK
// whose status changes jumps to the top, and the 5-minute sync has seen everything further down.
// The 2-day read (two filtered searches) is for the daily cleanup (full: true) — and for the
// first read after a server start or a gap of FULL_READ_AFTER_MS (KIPIS logged out, the night),
// when changes may have slid past the top 50 unseen.
const LIST_FRESH_MS = 60 * 1000;
const FULL_READ_AFTER_MS = 2 * 60 * 60 * 1000;
let lastListed = { at: 0, listed: null };
async function readPrkList(page, { fresh = false, full = false } = {}) {
  if (!fresh && !full && lastListed.listed && Date.now() - lastListed.at < LIST_FRESH_MS) return lastListed.listed;
  const { recentPrks, topPrks } = require('../KIPIS_skills/PRK/exportPrkList');
  const twoDays = full || Date.now() - lastListed.at > FULL_READ_AFTER_MS;
  const listed = await withAutomation(page, () => twoDays ? recentPrks(2) : topPrks());
  lastListed = { at: Date.now(), listed, full: twoDays };
  return listed;
}

async function syncWithKipis(reason, automatic, quietMs) {
  const blocked = automatic ? await autoBlocked(quietMs) : (isRunning ? 'another KIPIS job is running' : await kipisNotReady());
  if (blocked) return (lastKipisSync = { at: new Date().toISOString(), reason, skipped: blocked });
  if (!claimKipis()) return (lastKipisSync = { at: new Date().toISOString(), reason, skipped: KIPIS_BUSY });
  try {
    const page = getPage();
    const listed = await readPrkList(page, { fresh: !automatic || quietMs !== undefined });
    const changed = applyKipisList(listed, { recordExistingPrk });
    if (changed.length) console.log(`KIPIS sync (${reason}): ${changed.join('; ')}`);
    // S68 (owner, 2026-11-23: "pull and save the PRK the moment he finds the change"): a PRK the
    // sync has just seen leave Ruošiamas is fetched in the same turn — not on a later tick that
    // waits for a quiet KIPIS window, and also after the dashboard's button (it fetched nothing).
    const recent = orderStore.workDays().flatMap(d => orderStore.listOrders(d));
    await factsFromKeptPdfs(recent);
    const waitingPdfs = recent.filter(o => needsPrkPdf(o) && pdfDue(o)).slice(0, 5);
    if (waitingPdfs.length) await fetchPdfs(page, waitingPdfs);
    // S41 (owner, 2026-11-12): our drafts a colleague's PRK made unnecessary are deleted here, by
    // themselves — replaced by a colleague's submitted PRK, or the truck done and emailed (the
    // former "Delete these" button's case). Rule 7; each draft re-checked as Ruošiamas before Šalinti.
    let cleanup = null;
    if ([...prkDelete.finishedDrafts().values()].some(o => o.kipisStatus === prkDelete.DRAFT_STATUS)) {
      cleanup = await withAutomation(page, () => prkDelete.sweepFinished(page, `KIPIS sync (${reason})`, { listed }));
      if (cleanup.deleted.length || cleanup.failed.length) console.log(`KIPIS sync: drafts deleted ${cleanup.deleted.map(d => `${d.plate} ${d.number}`).join(', ') || 'none'}${cleanup.failed.length ? `; FAILED ${cleanup.failed.map(f => `${f.number}: ${f.error}`).join('; ')}` : ''}`);
    }
    lastKipisSync = { at: new Date().toISOString(), reason, read: listed.length, full: !!lastListed.full, changed, ...(cleanup ? { deleted: cleanup.deleted, deleteFailed: cleanup.failed } : {}) };
  } catch (err) {
    lastKipisSync = { at: new Date().toISOString(), reason, error: err.message };
    console.error('KIPIS sync failed:', err.message);
  } finally {
    isRunning = false;
    lastKipisSyncRun = Date.now();
  }
  return lastKipisSync;
}
app.get('/kipis/sync', (req, res) => res.json(lastKipisSync || {}));
app.post('/kipis/sync', async (req, res) => res.json(await syncWithKipis('dashboard button', false)));

// ── A19: the dispatch email, sent by the operator from the dashboard ─────────
// The office reads terminal@bpa.lt over POP3, which never shows server-side Drafts (operator,
// 2026-11-10), so the email is shown on the dashboard instead: a submitted order's *Email* button
// opens the preview (recipients from the routing table, subject, text, the PRK PDF); the operator
// may edit the subject/text and switch RoRo/KKT, then presses Send — the only way the code sends
// mail (SECURITY.md §5). The Cc copy to terminal@bpa.lt closes the order on the next RECHECK.
// The PDF is fetched from KIPIS into memory (D10) and kept for printing until the PRK is printed (S46).
const dispatchPdfs = new Map();   // order id → { number, filename, buffer }
const DISPATCH_LOG = path.join(__dirname, '../data/dispatch_sent.jsonl');

function dispatchOrder(id, date) {
  const order = orderStore.getOrder(String(id || ''), date || undefined);
  if (!order) return { error: 'Order not found' };
  if (!order.bulk && !order.docs?.PRK?.number) return { error: 'The order has no PRK number' };
  return { order };
}

// Bulk trucks are ordered by email before any PRK (the PRK follows the loaded weight): the
// vessel comes from the order's release or seller, as for filing.
async function bulkVessel(order) {
  const company = senderCompanies.deriveCompany(order.email?.from || '');
  const src = await owners.resolveOrder({ company, cargo: order.cargo, grossKg: Number(order.weight) || 24000 }, lotRegistry.ownLotsOf, orderStore.pendingReleaseKg);
  return { company, vessel: src.stop ? '' : (src.vessels || [])[0] || '', vessels: src.vessels || [], why: src.stop || '' };
}

// The order's submitted PRK as a PDF, for the print pack: from memory (fetched for the dispatch
// email) or from KIPIS (read-only, "Spausdinti"). { buffer } or { why } when it cannot be had now.
async function prkPdfFor(order) {
  const number = order.docs?.PRK?.number;
  if (!number) return { why: 'no PRK yet' };
  const cached = dispatchPdfs.get(order.id);
  if (cached && cached.number === number) return { buffer: cached.buffer };
  if (isRunning) return { why: 'KIPIS is busy with another job' };
  const notReady = await kipisNotReady();
  if (notReady) return { why: 'KIPIS is not open or logged out' };
  if (!claimKipis()) return { why: 'KIPIS is busy with another job' };
  try {
    const page = getPage();
    const pdf = await withAutomation(page, () => prkPdf.fetchPrkPdf(page, number));
    dispatchPdfs.set(order.id, { number, filename: pdf.filename, buffer: pdf.buffer });
    return { buffer: pdf.buffer };
  } catch (err) {
    return { why: `the PRK ${number} is not submitted yet (${err.message})` };
  } finally {
    isRunning = false;
  }
}

// The transport document for the print pack: the truck's CMR, or — without one — the
// važtaraščiai that came with the order email, the release added where it is missing.
// { buffers: [Buffer], label } ; label '' when there is none.
// The count transportDocsFor will give, from the stored email only (no KIPIS, no mail server).
function transportDocCount(order) {
  if (cmr.forOrder(order.id).length) return 1;
  const id = order.email?.messageId;
  if (!id || order.email?.from === 'KIPIS') return 0;
  const email = findByMessageId(id, orderStore.dateOf(order.id)) || {};
  return (email.attachments || []).filter(a => /\.pdf$/i.test(a.filename || a.attachmentId || '')).length;
}

async function transportDocsFor(order, cmrPdf) {
  if (cmrPdf) return { buffers: [cmrPdf], label: 'CMR', kind: 'CMR' };
  const email = (await orderEmail(order)) || {};
  const pdfs = (email.attachments || []).filter(a => /\.pdf$/i.test(a.filename || a.attachmentId || ''));
  if (!pdfs.length) return { buffers: [], label: '', kind: '' };
  const { releases } = await releaseStamp.releasesFor(order).catch(() => ({ releases: [] }));
  const buffers = [];
  let unstamped = 0;
  for (const a of pdfs) {
    try {
      const r = await releaseStamp.prepareWaybill(await fetchAttachmentBytes(email.messageId, a.attachmentId), releases, null);
      if (!r.found && !r.stamped && releases.length) unstamped++;
      buffers.push(r.buffer);
    } catch { /* an unreadable attachment is left out; the note counts what is in */ }
  }
  return { buffers, kind: 'važtaraštis', label: `važtaraštis${buffers.length > 1 ? ` (${buffers.length})` : ''}${unstamped ? ' — release not added, pick it in the truck window' : ''}` };
}

// CMR or važtaraštis × 1, then PRK × 1, as one PDF. X-Pack-Note says
// what is in it.
// part (S42): 'transport' — only the CMR / važtaraščiai; 'prk' — only the PRK; none — both.
async function sendPack(res, order, cmrPdf, terminal, part = null, doc = null) {
  const copies = cmr.copiesOf({ terminal, bulk: order.bulk });
  const docs = part === 'prk' ? { buffers: [], label: '' } : await transportDocsFor(order, cmrPdf);
  res.setHeader('X-Pack-Docs', String(docs.buffers.length));
  if (doc !== null) {
    if (!docs.buffers[doc]) return res.status(404).type('text/plain').send(`${order.plate} has no transport document ${doc + 1} (it has ${docs.buffers.length}).`);
    const one = await cmr.printPack([{ buffer: docs.buffers[doc], copies: copies.cmr }]);
    const name = docs.buffers.length > 1 ? `${docs.kind} ${doc + 1} of ${docs.buffers.length}` : docs.kind;
    res.setHeader('X-Pack-Note', encodeURIComponent(`${name} × ${copies.cmr}`));
    res.setHeader('Content-Disposition', `inline; filename="${order.plate.replace(/[^\w-]/g, '_')} ${doc + 1}.pdf"`);
    return res.type('application/pdf').send(one);
  }
  const prk = part === 'transport' ? {} : await prkPdfFor(order);
  if (part === 'transport' && !docs.buffers.length) return res.status(404).type('text/plain').send(`No CMR or važtaraštis for ${order.plate} — make the CMR in its window, then print again.`);
  if (part === 'prk' && !prk.buffer) return res.status(404).type('text/plain').send(`No PRK to print for ${order.plate} (${prk.why}).`);
  if (!docs.buffers.length && !prk.buffer) return res.status(404).type('text/plain').send(`Nothing to print yet for ${order.plate}: no CMR or važtaraštis, and no PRK (${prk.why}).`);
  const pack = await cmr.printPack([...docs.buffers.map(b => ({ buffer: b, copies: copies.cmr })), { buffer: prk.buffer, copies: copies.prk }]);
  const note = [
    part !== 'prk' && (docs.buffers.length ? `${docs.label} × ${copies.cmr}` : 'no CMR or važtaraštis'),
    part !== 'transport' && (prk.buffer ? `PRK × ${copies.prk}` : `no PRK (${prk.why})`),
  ].filter(Boolean).join(', ');
  res.setHeader('X-Pack-Note', encodeURIComponent(note));
  res.setHeader('Content-Disposition', `inline; filename="${part === 'prk' ? 'PRK ' : ''}${order.plate.replace(/[^\w-]/g, '_')}.pdf"`);
  res.type('application/pdf').send(pack);
}

app.get('/dispatch/preview', async (req, res) => {
  const { id, date } = req.query;
  // quick=1 returns the text at once, without the KIPIS PDF fetch and the inbox check (seconds),
  // so the dialog never sits empty; the dashboard then asks again for the rest.
  const quick = req.query.quick === '1';
  const { order, error } = dispatchOrder(id, date);
  if (error) return res.status(404).json({ error });
  if (order.bulk) {
    try {
      const fileDate = date || orderStore.dateOf(order.id) || todayString();
      const v = await bulkVessel(order);
      const mail = dispatchEmail.composeBulkDispatch(order, fileDate, v);
      if (v.vessels.length > 1) mail.missing.push(`check the vessel (${v.vessels.join(', ')})`);
      if (v.why) mail.missing.push(`vessel not found — ${v.why}`);
      let sentByHand = false;
      if (!quick) try { sentByHand = await dispatchEmail.alreadySent(order.plate); } catch { /* inbox unreachable: no warning */ }
      return res.json({
        status: 'ok', bulk: true, id: order.id, date: fileDate, plate: order.plate, prk: null,
        terminal: mail.terminal, recipients: BULK_DISPATCH_RECIPIENTS, cc: DISPATCH_CC,
        subject: mail.subject, text: mail.text.replace(/\r\n/g, '\n'), missing: mail.missing,
        pdf: null, sentByHand, sent: order.dispatchSent || null, signature: dispatchEmail.signatureHtml('/bpa-logo.png'),
        cmr: cmr.forOrder(order.id)[0]?.number || null, canMoveTomorrow: fileDate <= todayString(),
      });
    } catch (err) {
      return res.json({ status: 'error', message: err.message });
    }
  }
  const number = order.docs.PRK.number;
  try {
    if (!quick && (!dispatchPdfs.has(order.id) || dispatchPdfs.get(order.id).number !== number)) {
      const notReady = await kipisNotReady();
      if (notReady) { console.warn(`Email preview ${order.plate}: PRK PDF not fetched — ${notReady}`); return res.json({ status: 'error', message: notReady }); }
      if (!await claimKipisWaiting()) { console.warn(`Email preview ${order.plate}: PRK PDF not fetched — KIPIS busy for 90 s`); return res.json({ status: 'error', message: KIPIS_BUSY }); }
      try {
        const page = getPage();
        const pdf = await withAutomation(page, () => prkPdf.fetchPrkPdf(page, number));
        dispatchPdfs.set(order.id, { number, filename: pdf.filename, buffer: pdf.buffer });
        orderStore.setPrkPdfFetched(order.id, number);
        console.log(`Email preview ${order.plate}: PRK ${number} fetched on demand`);
      } catch (err) {
        console.warn(`Email preview ${order.plate}: PRK ${number} PDF fetch failed — ${err.message}`);
        throw err;
      } finally {
        isRunning = false;
      }
    }
    const { getBagKg } = require('../KIPIS_skills/PRK/navigateToCargo');
    const fileDate = date || orderStore.dateOf(order.id) || todayString();
    const mail = dispatchEmail.composeDispatch(order, fileDate, getBagKg(order.cargo));
    let sentByHand = false;
    if (!quick) try { sentByHand = await dispatchEmail.alreadySent(order.plate); } catch { /* inbox unreachable: no warning */ }
    const cached = dispatchPdfs.get(order.id);
    const pdf = cached && cached.number === number ? cached : null;
    res.json({
      status: 'ok', quick, id: order.id, date: fileDate, plate: order.plate, prk: number,
      terminal: mail.terminal, recipients: DISPATCH_RECIPIENTS, cc: DISPATCH_CC,
      subject: mail.subject, text: mail.text.replace(/\r\n/g, '\n'), missing: mail.missing,
      pdf: pdf && { filename: pdf.filename, bytes: pdf.buffer.length },
      sentByHand, sent: order.dispatchSent || null, signature: dispatchEmail.signatureHtml('/bpa-logo.png'),
      cmr: cmr.forOrder(order.id)[0]?.number || null, canMoveTomorrow: fileDate <= todayString(),
    });
  } catch (err) {
    res.json({ status: 'error', message: err.message });
  }
});

// The previewed PDF, shown in the browser (not saved on the PC).
app.get('/dispatch/pdf', (req, res) => {
  const pdf = dispatchPdfs.get(String(req.query.id || ''));
  if (!pdf) return res.status(404).send('Open the email preview first.');
  res.type('application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${pdf.filename}"`);
  res.send(pdf.buffer);
});

// The operator's Send. Recipients come only from the routing table (terminal: roro | kkt).
app.post('/dispatch/send', async (req, res) => {
  const { id, date, terminal, subject, text, tomorrow } = req.body || {};
  const { order, error } = dispatchOrder(id, date);
  if (error) return res.status(404).json({ error });
  if (order.dispatchSent) return res.json({ status: 'error', message: `Already sent by PortSystem at ${order.dispatchSent.at.slice(11, 16)} UTC.` });
  const table = order.bulk ? BULK_DISPATCH_RECIPIENTS : DISPATCH_RECIPIENTS;
  if (!table[terminal]) return res.status(400).json({ error: 'terminal must be roro or kkt' });
  if (!String(subject || '').trim() || !String(text || '').trim()) return res.status(400).json({ error: 'Subject and text are required' });
  // Bagged: the PRK PDF loaded by the preview. Bulk: no attachment — the PRK comes after loading.
  const pdf = order.bulk ? null : dispatchPdfs.get(order.id);
  if (!order.bulk && (!pdf || pdf.number !== order.docs.PRK.number)) return res.json({ status: 'error', message: 'Open the email preview again — the PRK PDF is not loaded.' });

  // KKT gets the truck's CMR too (owner, 2026-11-11); Ro-Ro never — its copies go on paper.
  const lastCmr = terminal === 'kkt' ? cmr.forOrder(order.id)[0] : null;
  const cmrFile = lastCmr ? { filename: `CMR ${lastCmr.number.replace(/[^\w-]/g, '_')}.pdf`, buffer: await cmr.reprint(lastCmr.number) } : null;

  const from = process.env.IMAP_USER;
  const to = table[terminal];
  const raw = dispatchEmail.buildMime({
    from, to, cc: DISPATCH_CC, subject: String(subject).trim(),
    ...dispatchEmail.withSignature(text), attachments: [pdf, cmrFile],
  });
  try {
    const reply = await smtpSend.sendRaw(raw, { from, recipients: [...to, ...DISPATCH_CC] });
    const record = { at: new Date().toISOString(), terminal, to, prk: pdf ? pdf.number : null, cmr: lastCmr ? lastCmr.number : null, bulk: !!order.bulk, subject: String(subject).trim() };
    orderStore.setDispatchSent(order.id, record, { date: date || undefined });
    // A bulk truck is now ordered: the terminal loads it and reports the weight for the PRK.
    if (order.bulk && !orderStore.CLOSED_STATES.includes(order.state)) {
      orderStore.setState(order.id, 'gate_pass_ordered', { actor: 'operator', detail: 'loading ordered by email from the dashboard — PRK after the weight', date: date || undefined });
    }
    require('fs').appendFileSync(DISPATCH_LOG, JSON.stringify({ ...record, plate: order.plate, orderId: order.id, server: reply }) + '\n');
    // The PDF stays for printing (S46); prepareDispatches drops it once the PRK is printed.
    console.log(`Dispatch email sent: ${order.plate} ${pdf ? pdf.number : '(bulk loading order)'} → ${to.join(', ')} (${reply})`);
    let moved = null;
    if (tomorrow) try { moved = moveToTomorrow(order.id, date); } catch (err) { moved = { error: err.message }; console.error(`Move to tomorrow ${order.plate}:`, err.message); }
    res.json({ status: 'ok', sentTo: to, moved });
  } catch (err) {
    console.error(`Dispatch email for ${order.plate} failed:`, err.message);
    res.json({ status: 'error', message: `Not sent — ${err.message}` });
  }
});

// Owner, 2026-12-02: the dispatch email's "Move to tomorrow" tick. After the email went (it says
// RYTOJ), the truck goes to tomorrow's list with its PRK and sent email (orderStore.moveToDay); its
// Excel row is copied to tomorrow's file so the CMR still finds the driver. The email is already
// sent, so a failed move is reported, not thrown. Returns { to, id } or { error }.
function moveToTomorrow(id, date) {
  const d = new Date(); d.setDate(d.getDate() + 1);
  const day = todayString(d);
  const src = orderStore.getOrder(id, date || undefined);
  if (!src) return { error: 'Order not found' };
  if ((orderStore.dateOf(src.id) || '') >= day) return { error: `${src.plate} is already on ${orderStore.dateOf(src.id)}.` };
  try {
    const row = dispatchEmail.excelRow(orderStore.dateOf(src.id), src.plateNorm) || {};
    appendOrderRow({ plate: src.plate, driver: row.Driver || '', cargo: src.cargo, weight: src.weight, sender: src.email?.from || '', received: src.email?.received || '', bulk: src.bulk, date: day });
  } catch (err) { console.warn(`Move to tomorrow ${src.plate}: Excel row not copied — ${err.message}`); }
  const { order, error } = orderStore.moveToDay(src.id, day, { actor: 'operator', detail: 'moved to tomorrow with the dispatch email (RYTOJ)' });
  if (error) { console.warn(`Move to tomorrow ${src.plate}: ${error}`); return { error }; }
  if (dispatchPdfs.has(src.id)) { dispatchPdfs.set(order.id, dispatchPdfs.get(src.id)); dispatchPdfs.delete(src.id); }
  console.log(`Moved to tomorrow: ${src.plate} ${src.id} → ${order.id}`);
  return { to: day, id: order.id };
}

// S81 (owner, 2026-12-04, NGH350//GM923 listed for 07.12: "need an option to move it to today as
// he is coming early"): the truck window's "Move to today" for a truck on a later day's list. The
// truck — PRK, sent email, history — becomes today's record (orderStore.moveToDay); its Excel row
// is copied to today's file so the CMR still finds the driver.
app.post('/order/move-today', (req, res) => {
  const src = req.body?.id && orderStore.getOrder(String(req.body.id));
  if (!src) return res.status(404).json({ error: 'Order not found' });
  const day = todayString();
  if ((orderStore.dateOf(src.id) || '') <= day) return res.json({ status: 'error', message: `${src.plate} is already on today's list or earlier.` });
  if (src.state === 'filing') return res.json({ status: 'error', message: `${src.plate} is being filed in KIPIS right now — try again in a minute` });
  try {
    const row = dispatchEmail.excelRow(orderStore.dateOf(src.id), src.plateNorm) || {};
    appendOrderRow({ plate: src.plate, driver: row.Driver || '', cargo: src.cargo, weight: src.weight, sender: src.email?.from || '', received: src.email?.received || '', bulk: src.bulk, date: day });
  } catch (err) { console.warn(`Move to today ${src.plate}: Excel row not copied — ${err.message}`); }
  const { order, error } = orderStore.moveToDay(src.id, day, { actor: 'operator', detail: 'coming early — moved to today by hand' });
  if (error) return res.json({ status: 'error', message: error });
  if (dispatchPdfs.has(src.id)) { dispatchPdfs.set(order.id, dispatchPdfs.get(src.id)); dispatchPdfs.delete(src.id); }
  console.log(`Moved to today: ${src.plate} ${src.id} → ${order.id}`);
  res.json({ status: 'ok', id: order.id });
});

// A10: a truck that stopped on a KIPIS hiccup (never after Saugoti) goes back in line by itself,
// 10+ minutes later, at most twice — then it stays for the operator.
const RETRY_AFTER_MS = 10 * 60 * 1000;
function retryStopped() {
  for (const o of [...orderStore.listOrders(), ...orderStore.listFuture()]) {
    if (o.state !== 'failed' || o.bulk || o.lastFailure?.kind !== 'transient') continue;
    if (Date.now() - new Date(o.lastFailure.at).getTime() < RETRY_AFTER_MS) continue;
    const n = o.lastFailure.autoRetries + 1;
    if (orderStore.requeue(o.id, { actor: 'system', detail: `automatic retry ${n} of ${orderStore.AUTO_RETRY_LIMIT}`, auto: true })) {
      console.log(`Auto retry: ${o.plate} back in line (${n} of ${orderStore.AUTO_RETRY_LIMIT})`);
    }
  }
}

// S61: trucks that stopped on a lot / release question ("lot choice — owner not confirmed …",
// "order source — … set it on the Lots page") go back in line as soon as the operator answers it
// — on the truck card or the Lots page — and a round starts. Every truck the answer may unblock,
// not only the one clicked; one that is still not answered stops again with its reason.
// Never a truck with a PRK or one that failed after Saugoti (orderStore.requeue).
const LOT_STOP = /not saved — (lot choice|order source) — /;
function requeueLotStops(what) {
  const back = [];
  for (const o of [...orderStore.listOrders(), ...orderStore.listFuture()]) {
    if (o.state !== 'failed' || o.docs?.PRK?.number) continue;
    if (!LOT_STOP.test((o.history || []).slice(-1)[0]?.detail || '')) continue;
    if (!o.lastFailure) orderStore.markFailure(o.id, 'data');   // stopped before failures were recorded
    if (orderStore.requeue(o.id, { actor: 'operator', detail: `${what} — filing again` })) back.push(o.plate);
  }
  if (back.length) {
    console.log(`Lots: ${what} — back in line: ${back.join(', ')}`);
    setTimeout(() => autoRound('lot settings changed', OPERATOR_ACTION_QUIET_MS).catch(err => console.error('Auto round:', err.message)), 1000);
  }
  return back;
}

// One automatic round: file what is ready, then see what the operator has submitted.
async function autoRound(reason, quietMs) {
  retryStopped();
  await autoFile(reason, quietMs);
  // S51 (owner, 2026-11-12): after a filing the operator asked for, the KIPIS window is theirs —
  // they go straight to Pateikti. The list check that followed pulled the page away to the PRK
  // list for ~10 s. It runs on the shift tick instead (every 5 min, and a minute after Pateikti).
  if (quietMs === OPERATOR_ACTION_QUIET_MS) return;
  await syncWithKipis(reason, true);
}

const inShift = () => { const h = new Date().getHours(); return h >= AUTO_FILE_HOURS[0] && h < AUTO_FILE_HOURS[1]; };

// S8: once Pateikti is seen, the dispatch email is made ready — the PRK PDF is fetched from KIPIS
// into memory (never to disk, D10), so the operator's Send email opens at once and does not wait
// for the KIPIS window. Sending stays the operator's click (D11). A few per tick; a PDF that
// could not be fetched is tried again next tick, and the preview still fetches on demand.
// S46 (owner, 2026-11-12): the same fetch keeps the PDF for printing too — bagged: kept after
// Send until the PRK is printed; bulk (no PRK in its email): fetched once the check sees the PRK
// Pateiktas or any later status. Still memory only (D10); after a restart Print fetches it again.
const prkPrinted = o => !!o.printedAt || (o.printedParts || []).includes('prk');
// A PRK a person filed (not one this system saved) whose PDF has not been read for its weight yet
// (owner, 2026-11-30: DBG222//TU222 went done on a colleague's PRK with no weight recorded).
const prkMadeByPerson = o => {
  const n = o.docs?.PRK?.number;
  return !!n && !(o.history || []).some(h => /PRK draft saved/.test(h.detail || '') && (h.detail || '').includes(n));
};
function needsPrkFacts(o) {
  const number = o.docs?.PRK?.number;
  if (!number || o.prkFacts?.number === number || o.state === 'cancelled' || !prkMadeByPerson(o)) return false;
  const status = String(o.docs.PRK.status || '');
  return kipisSync.PRK_SUBMITTED.test(status) || kipisSync.PRK_LOADED.test(status);
}
// Its weight, lot and customs document go on the order and on the truck's waiting stock entry.
async function readPrkFacts(o, buffer) {
  const number = o.docs.PRK.number;
  try {
    const facts = await require('./core/prkFacts').factsFromPdf(buffer);
    const order = orderStore.setPrkFacts(o.id, number, facts);
    console.log(`PRK ${number} (${o.plate}, made by a person): ${facts.grossKg ? `${facts.grossKg} kg gross` : 'no total weight found'}${facts.lots.length ? `, lot ${facts.lots.join(', ')}` : ''}`);
    try { helmStock.pendingFromPrk(order, facts); } catch (err) { console.warn(`HELM stock: ${o.plate} waiting entry not updated from PRK ${number}: ${err.message}`); }
  } catch (err) {
    console.error(`Reading PRK ${number}'s PDF (${o.plate}) failed:`, err.message);
  }
}
// PDFs already in memory need no KIPIS: read them straight away.
async function factsFromKeptPdfs(orders) {
  for (const o of orders) {
    const pdf = dispatchPdfs.get(o.id);
    if (pdf && pdf.number === o.docs?.PRK?.number && needsPrkFacts(o)) await readPrkFacts(o, pdf.buffer);
  }
}
function needsPrkPdf(o) {
  const number = o.docs?.PRK?.number;
  if (!number || dispatchPdfs.get(o.id)?.number === number) return false;
  if (needsPrkFacts(o)) return true;   // even after a restart, or a truck already printed
  // S68: the mark stops a restart from fetching every PDF again — except a bagged truck still
  // waiting for its email: its PDF is needed for Send (after a restart it was missing).
  if (o.prkPdfFetched === number && (o.bulk || o.state !== 'submitted' || o.dispatchSent)) return false;
  if (o.bulk) {
    const status = String(o.docs.PRK.status || '');
    return !prkPrinted(o) && o.state !== 'cancelled'
      && (kipisSync.PRK_SUBMITTED.test(status) || kipisSync.PRK_LOADED.test(status));
  }
  return o.state === 'submitted' && !o.dispatchSent;
}
// A kept PDF goes once its PRK is printed, the truck is cancelled, or the order is no longer listed.
function dropPrintedPdfs(orders) {
  const byId = new Map(orders.map(o => [o.id, o]));
  for (const id of dispatchPdfs.keys()) {
    const o = byId.get(id);
    if (!o || o.state === 'cancelled' || (prkPrinted(o) && (o.bulk || o.dispatchSent))) dispatchPdfs.delete(id);
  }
}

// A PDF that cannot be fetched is tried again later, not every minute (each try takes the KIPIS
// window to the PRK list), and one failure no longer stops the others. After PDF_MAX_TRIES it
// waits for the operator's own Print or Send email, which still fetch on demand.
const PDF_RETRY_MS = 5 * 60 * 1000;
const PDF_MAX_TRIES = 4;
const pdfFailures = new Map();   // PRK number → { tries, nextAt }
const pdfDue = o => {
  const f = pdfFailures.get(o.docs.PRK.number);
  return !f || (f.tries < PDF_MAX_TRIES && Date.now() >= f.nextAt);
};

async function prepareDispatches() {
  const recent = orderStore.workDays().flatMap(d => orderStore.listOrders(d));
  await factsFromKeptPdfs(recent);
  dropPrintedPdfs(recent);
  const waiting = recent.filter(o => needsPrkPdf(o) && pdfDue(o)).slice(0, 3);
  if (!waiting.length || await autoBlocked(AFTER_PATEIKTI_QUIET_MS)) return;   // the operator has just pressed Pateikti: a short wait is enough
  if (!claimKipis()) return;
  try {
    await fetchPdfs(getPage(), waiting);
  } finally {
    isRunning = false;
  }
}
// The PRK PDFs of these orders, into memory. Must be called with isRunning held.
async function fetchPdfs(page, waiting) {
    for (const o of waiting) {
      const number = o.docs.PRK.number;
      try {
        const pdf = await withAutomation(page, () => prkPdf.fetchPrkPdf(page, number));
        dispatchPdfs.set(o.id, { number, filename: pdf.filename, buffer: pdf.buffer });
        orderStore.setPrkPdfFetched(o.id, number);
        pdfFailures.delete(number);
        if (needsPrkFacts(o)) await readPrkFacts(o, pdf.buffer);
        console.log(o.bulk
          ? `PRK ready to print: ${o.plate} ${number} (${o.docs.PRK.status}; PDF in memory)`
          : `Dispatch email ready: ${o.plate} ${number} (PDF in memory, for Send and for printing)`);
      } catch (err) {
        const tries = (pdfFailures.get(number)?.tries || 0) + 1;
        pdfFailures.set(number, { tries, nextAt: Date.now() + PDF_RETRY_MS * 2 ** (tries - 1) });
        console.error(`Preparing a dispatch email failed (${o.plate}, try ${tries} of ${PDF_MAX_TRIES}${tries >= PDF_MAX_TRIES ? ' — left for Print / Send email' : ''}):`, err.message);
      }
    }
}

// The shift tick, once a minute 08:00–18:00. It used to be a round every 15 minutes: after a KIPIS
// login, or while the operator was using the KIPIS window, a ready truck waited up to 15 minutes
// (seen 2026-11-11). Now:
//   - KIPIS closed or logged out → open it and type the login, so only the MFA code is left for
//     a person (KIPIS_AUTO_OPEN=false in .env turns this off);
//   - something ready → file it (a no-op when nothing is ready or KIPIS is busy);
//   - KIPIS's PRK list → the desk follows it, right after a Pateikti or every KIPIS_SYNC_EVERY_MS.
const KIPIS_AUTO_OPEN = process.env.KIPIS_AUTO_OPEN !== 'false';
const AFTER_PATEIKTI_QUIET_MS = 30 * 1000;
let ticking = false, pateiktiSeen = 0;
async function shiftTick() {
  if (!inShift() || ticking) return;
  ticking = true;
  try {
    if (KIPIS_AUTO_OPEN && !kipisOpening && !isRunning && (!kipisOpen() || sessionStatus().state === 'login')) {
      console.log('KIPIS is not logged in — opening the login; waiting for the MFA code');
      openKipisOnce().catch(err => console.error('Automatic KIPIS login:', err.message));
      return;
    }
    retryStopped();
    await autoFile('shift timer');
    // The operator pressed Pateikti in the KIPIS window since the last read: look now, once the
    // window has been still for AFTER_PATEIKTI_QUIET_MS, so Send email shows within a minute or
    // two instead of after the next 5-minute read.
    const pateiktiAt = kipisOpen() ? await operatorPateiktiAt(getPage()) : 0;
    const justSubmitted = pateiktiAt > pateiktiSeen;
    // One KIPIS check (S43): right after your Pateikti, else every KIPIS_SYNC_EVERY_MS.
    if (justSubmitted || Date.now() - lastKipisSyncRun >= KIPIS_SYNC_EVERY_MS) {
      const w = await syncWithKipis(justSubmitted ? 'after your Pateikti' : 'shift timer', true, justSubmitted ? AFTER_PATEIKTI_QUIET_MS : undefined);
      if (w && !w.skipped) pateiktiSeen = pateiktiAt;
    }
    await prepareDispatches();
    await processPlateAmends();   // S59: a draft whose plates changed while KIPIS was busy
    await processWeightAmends();  // S62: a draft whose weight changed while KIPIS was busy
    await incomingKipisTick();    // incoming trucks: VZT / PRK drafts, statuses
    await containerTick();        // containers Smeltė → Ro-Ro: loading PRK drafts, statuses, ETA
  } catch (err) {
    console.error('Shift tick:', err.message);
  } finally {
    ticking = false;
  }
}
setInterval(shiftTick, 60 * 1000);
setTimeout(shiftTick, 10 * 1000);   // and right after start

// Mail is checked by the server itself (operator, 2026-11-10 — reverses D1): every
// MAIL_CHECK_MINUTES (default 5; 0 turns it off), round the clock, because a check reads today's
// mail only and an order that arrived after the day's last check was never read. Only emails not
// seen before go to the AI extraction. New trucks are filed straight away during the shift;
// outside it they wait for the 08:00 round.
const MAIL_CHECK_MINUTES = process.env.MAIL_CHECK_MINUTES === undefined ? 5 : (parseFloat(process.env.MAIL_CHECK_MINUTES) || 0);
async function mailTick() {
  try {
    const r = await gmailRoute.checkMail({ by: 'timer' });
    if (!r) return;   // the operator's own check is running
    const s = r.summary;
    if (s.total) console.log(`Mail timer: ${s.total} new email(s), ${s.saved} truck(s) saved`);
    if (inShift() && (s.saved || s.prkMarked)) await autoRound('mail timer');
    if (inShift() && s.plateChanges) await processPlateAmends();   // S59: a reply corrected plates
  } catch (err) {
    console.error('Mail timer:', err.message);
  }
}
if (MAIL_CHECK_MINUTES > 0) {
  setInterval(mailTick, MAIL_CHECK_MINUTES * 60 * 1000);
  setTimeout(mailTick, 20 * 1000);   // and once shortly after start
}
app.get('/mail/auto', (req, res) => res.json({ minutes: MAIL_CHECK_MINUTES }));

// Read-only (A5): the PRKs KIPIS has for the last 2 days, and which of today's orders each would
// stop from being filed again. Clears the list filters afterwards.
app.get('/prk/recent', async (req, res) => {
  if (isRunning) return res.json({ status: 'error', message: 'Already running. Wait for the current job.' });
  const notReady = await kipisNotReady();
  if (notReady) return res.json({ status: 'error', message: notReady });
  if (!claimKipis()) return res.json({ status: 'error', message: KIPIS_BUSY });
  try {
    const { recentPrks } = require('../KIPIS_skills/PRK/exportPrkList');
    const listed = await withAutomation(getPage(), () => recentPrks(2));
    const orders = orderStore.listOrders().filter(o => !['cancelled', 'rejected'].includes(o.state))
      .map(o => ({ id: o.id, plate: o.plate, state: o.state, own: o.docs?.PRK?.number || null, listed: listedPrkFor(o, listed)?.number || null }));
    res.json({ status: 'ok', count: listed.length, orders, listed });
  } catch (err) {
    res.json({ status: 'error', message: err.message });
  } finally {
    isRunning = false;
  }
});

// The old Pateikti-watch routes answer with the KIPIS sync (S43).
app.get('/prk/watch', (req, res) => res.json(lastKipisSync || {}));
app.post('/prk/watch', async (req, res) => res.json(await syncWithKipis('dashboard button', false)));

app.get('/queue/auto', (req, res) => res.json(lastAutoFile || {}));

app.post('/queue/file-all', async (req, res) => {
  if (isRunning) return res.json({ status: 'error', message: 'Already running. Wait for the current job.' });
  const notReady = await kipisNotReady();
  if (notReady) return res.json({ status: 'error', message: notReady });
  if (!claimKipis()) return res.json({ status: 'error', message: KIPIS_BUSY });
  try {
    res.json({ status: 'ok', ...(await fileAllReady('batch: File all ready')) });
  } catch (err) {
    console.error('Batch failed:', err.message);
    res.json({ status: 'error', message: err.message });
  } finally {
    isRunning = false;
  }
});

// Sekimas → Kroviniai (unless already there), then the Pavadinimas filter. Read-only.
async function kipisSearch(q) {
  const page = getPage();
  return withAutomation(page, async () => {   // Pateikti guard armed while the machine drives
    if (!await page.locator('[id$=":fPavadinimas"]').isVisible()) {
      await page.getByText('Sekimas', { exact: true }).first().click();
      await page.waitForLoadState('networkidle');
      await page.locator('text="Kroviniai"').click();
      await page.waitForLoadState('networkidle');
    }
    return searchLots(page, q);
  });
}

// Read-only: every visible field on the KIPIS page as it is now (label, name, type, value) and
// the tab links — for seeing what a run stopped on without the operator describing the screen.
app.get('/kipis/fields', async (req, res) => {
  if (!kipisOpen()) return res.json({ status: 'error', message: KIPIS_CLOSED });
  try {
    const page = getPage();
    const { fields, buttons } = await captureFormState(page);
    const tabs = await page.locator('a[onclick]').evaluateAll(as => as
      .filter(a => a.offsetParent).map(a => ({ text: a.textContent.replace(/\s+/g, ' ').trim(), onclick: a.getAttribute('onclick') || '' })));
    // Validation and info messages (JSF renders them in red spans / message lists).
    const messages = await page.locator('[class*="rror"], [class*="essage"], [class*="arning"], font[color="red"], span[style*="red"]')
      .evaluateAll(els => [...new Set(els.filter(e => e.offsetParent).map(e => e.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean))]);
    res.json({ status: 'ok', url: page.url(), title: await page.title(), fields, buttons, tabs, messages });
  } catch (err) {
    res.json({ status: 'error', message: err.message });
  }
});

// ── Daily cleanup of unused PRK drafts (RULES.md Rule 7) ─────────────────────
// Operator, 2026-11-10: a PRK is always for today or tomorrow, so PortSystem's Ruošiamas drafts
// for orders 2+ days old are deleted automatically — no button to forget. Once a day, the first
// time after 06:00 that KIPIS is open and nothing else is running; a failed or skipped attempt is
// retried the next hour. Every deletion goes to data/prk_deletions.jsonl; the last run is kept in
// data/prk_cleanup.json for the dashboard.
const CLEANUP_STATE_PATH = path.join(__dirname, '../data/prk_cleanup.json');
const CLEANUP_FROM_HOUR  = 6;

function cleanupState() {
  try { return JSON.parse(require('fs').readFileSync(CLEANUP_STATE_PATH, 'utf8')); } catch { return {}; }
}

// opts.minAgeDays: 2 for the daily run (default); 0 for the operator's Run now (today's too).
async function runCleanup(by, opts = {}) {
  if (isRunning) return { status: 'busy', message: 'Another KIPIS job is running.' };
  const notReady = await kipisNotReady();
  if (notReady) return { status: 'error', message: notReady };
  if (!claimKipis()) return { status: 'busy', message: KIPIS_BUSY };
  console.log(`PRK cleanup: starting (${by})`);
  const state = { at: new Date().toISOString(), by };
  try {
    const page = getPage();
    // The 2-day read belongs here (owner, 2026-11-13): the 5-minute sync reads only the top 50,
    // so the cleanup brings the desk fully in line with KIPIS's last 2 days first. A failed read
    // does not stop the sweep — it has its own Ruošiamas read.
    try {
      const listed = await readPrkList(page, { full: true });
      const changed = applyKipisList(listed, { recordExistingPrk });
      if (changed.length) console.log(`KIPIS sync (${by}, 2 days): ${changed.join('; ')}`);
      lastKipisSync = { at: new Date().toISOString(), reason: `${by} (2 days)`, read: listed.length, full: true, changed };
      lastKipisSyncRun = Date.now();
    } catch (err) {
      console.warn(`PRK cleanup: the 2-day KIPIS read failed (${err.message}) — sweeping anyway`);
    }
    Object.assign(state, { status: 'ok' }, await withAutomation(page, () => prkDelete.sweepDrafts(page, by, opts)));
    if (state.failed.length) state.status = 'stopped';
  } catch (err) {
    console.error('PRK cleanup failed:', err.message);
    Object.assign(state, { status: 'error', message: err.message });
  } finally {
    isRunning = false;
  }
  // A day counts as done only after a complete run; otherwise the next hour tries again.
  if (state.status === 'ok') state.doneFor = todayString();
  else if (cleanupState().doneFor === todayString()) state.doneFor = todayString();
  require('fs').writeFileSync(CLEANUP_STATE_PATH, JSON.stringify(state, null, 1));
  return state;
}

async function dailyCleanupTick() {
  if (new Date().getHours() < CLEANUP_FROM_HOUR) return;
  if (cleanupState().doneFor === todayString()) return;
  if (await autoBlocked()) return;   // busy, logged out, or the operator is working in KIPIS: next hour
  await runCleanup('daily cleanup');
}
setInterval(() => { dailyCleanupTick().catch(err => console.error('PRK cleanup tick:', err.message)); }, 60 * 60 * 1000);
setTimeout(() => { dailyCleanupTick().catch(err => console.error('PRK cleanup tick:', err.message)); }, 5 * 60 * 1000);

app.get('/prk/cleanup', (req, res) => {
  res.json({ ...cleanupState(), minAgeDays: prkDelete.CLEANUP_MIN_AGE_DAYS });
});

// Dashboard "run now": the same cleanup, same 2-day rule — for a day KIPIS was closed all morning.
app.post('/prk/cleanup', async (req, res) => {
  // The operator's Run now also takes today's unused drafts (operator, 2026-11-10).
  res.json(await runCleanup('dashboard: run now', { minAgeDays: 0 }));
});

// "Delete finished": PortSystem's drafts for trucks already finished on another PRK and emailed
// (RULES.md Rule 7, operator 2026-11-11). GET lists them from the order files (no KIPIS read; the
// recorded status may be stale, the run checks KIPIS); POST deletes them.
app.get('/prk/finished', (req, res) => {
  const list = [...prkDelete.finishedDrafts()]
    .filter(([, o]) => o.kipisStatus === prkDelete.DRAFT_STATUS)
    .map(([number, o]) => ({ number, plate: o.plate, orderId: o.orderId }));
  res.json({ drafts: list });
});

app.post('/prk/cleanup-finished', async (req, res) => {
  if (isRunning) return res.json({ status: 'busy', message: 'Another KIPIS job is running.' });
  const notReady = await kipisNotReady();
  if (notReady) return res.json({ status: 'error', message: notReady });
  if (!claimKipis()) return res.json({ status: 'error', message: KIPIS_BUSY });
  try {
    const page = getPage();
    const recent = lastListed.listed && Date.now() - lastListed.at < FULL_READ_AFTER_MS ? lastListed.listed : [];
    const r = await withAutomation(page, () => prkDelete.sweepFinished(page, 'dashboard: delete finished', { listed: recent }));
    res.json({ status: r.failed.length ? 'stopped' : 'ok', ...r });
  } catch (err) {
    console.error('PRK cleanup (finished trucks) failed:', err.message);
    res.json({ status: 'error', message: err.message });
  } finally {
    isRunning = false;
  }
});

// One of PortSystem's own Ruošiamas drafts, by number — same gates as the sweep (Rule 7).
app.post('/prk/delete', async (req, res) => {
  const n = String(req.body?.number || '').trim();
  if (!/^\d{6}-\d{6}-PRK$/.test(n)) return res.status(400).json({ error: 'number must be a PRK number' });
  if (isRunning) return res.json({ status: 'error', message: 'Already running. Wait for the current job.' });
  const notReady = await kipisNotReady();
  if (notReady) return res.json({ status: 'error', message: notReady });
  if (!claimKipis()) return res.json({ status: 'error', message: KIPIS_BUSY });
  console.log(`Received request: prk/delete | ${n}`);
  try {
    const page = getPage();
    const r = await withAutomation(page, () => prkDelete.deleteOurDraft(page, n, null, 'operator request'));
    res.json({ status: 'ok', ...r });
  } catch (err) {
    res.json({ status: 'error', message: err.message });
  } finally {
    isRunning = false;
  }
});

// Read-only check of A19's PDF step: fetches a submitted PRK's PDF in memory and reports it —
// nothing is saved (D10).
app.get('/prk/pdf-check', async (req, res) => {
  const n = String(req.query.n || '').trim();
  if (!/^\d{6}-\d{6}-PRK$/.test(n)) return res.status(400).json({ error: 'n must be a PRK number' });
  if (isRunning) return res.json({ status: 'error', message: 'Already running. Wait for the current job.' });
  const notReady = await kipisNotReady();
  if (notReady) return res.json({ status: 'error', message: notReady });
  if (!claimKipis()) return res.json({ status: 'error', message: KIPIS_BUSY });
  try {
    const page = getPage();
    const pdf = await withAutomation(page, () => prkPdf.fetchPrkPdf(page, n));
    res.json({ status: 'ok', filename: pdf.filename, bytes: pdf.buffer.length, prkStatus: pdf.status });
  } catch (err) {
    res.json({ status: 'error', message: err.message });
  } finally {
    isRunning = false;
  }
});

// Read-only: opens a KIPIS document by number (universal search) and returns its header.
app.get('/prk/open', async (req, res) => {
  const n = String(req.query.n || '').trim();
  if (!/^\d{6}-\d{6}-PRK$/.test(n)) return res.status(400).json({ error: 'n must be a PRK number' });
  if (isRunning) return res.json({ status: 'error', message: 'Already running. Wait for the current job.' });
  const notReady = await kipisNotReady();
  if (notReady) return res.json({ status: 'error', message: notReady });
  if (!claimKipis()) return res.json({ status: 'error', message: KIPIS_BUSY });
  try {
    const page = getPage();
    // ?via=list opens it from the Ruošiamas list (the way deletion does), else universal search.
    // ?via=submitted: from the list filtered by submission date yesterday–today (a submitted PRK).
    const day = n => { const d = new Date(); d.setDate(d.getDate() - n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
    const open = req.query.via === 'list' ? prkDelete.openFromDraftList
      : req.query.via === 'submitted' ? (p, num) => prkDelete.openFromList(p, num, { dateFrom: day(1), dateTo: day(0) }, 'the submitted PRKs of yesterday–today')
      : prkDelete.openDocument;
    const header = await withAutomation(page, () => open(page, n));
    const buttons = await page.locator('input[type="button"]:visible, input[type="submit"]:visible')
      .evaluateAll(bs => bs.map(b => ({ value: b.value, name: b.name })));
    res.json({ status: 'ok', title: await page.title(), header, buttons });
  } catch (err) {
    res.json({ status: 'error', message: err.message });
  } finally {
    isRunning = false;
  }
});

// Brings our Ruošiamas drafts filed before the run did it up to what Pateikti needs: Siuntėjas
// valstybė = Lietuva, and (bagged) the cargo line's "43, Krepšys". Drafts only (Rule 8): each
// opened from the Ruošiamas list. { prk } = one draft; {} = every drafted order of ours today.
app.post('/prk/amend', async (req, res) => {
  const one = String(req.body?.prk || '').trim();
  const filed = orderStore.prkNumbersFiled({ maxAgeDays: 1 });
  const targets = [...filed.entries()].filter(([n, o]) => !o.superseded && (one ? n === one : o.state === 'drafted'));
  if (one && !targets.length) return res.json({ status: 'error', message: `${one} was not filed by PortSystem` });
  if (isRunning) return res.json({ status: 'error', message: 'Already running.' });
  const notReady = await kipisNotReady();
  if (notReady) return res.json({ status: 'error', message: notReady });
  if (!claimKipis()) return res.json({ status: 'error', message: KIPIS_BUSY });
  const results = [];
  try {
    const page = getPage();
    for (const [n, o] of targets) {
      const order = orderStore.getOrder(o.orderId, o.date);
      try {
        const done = await withAutomation(page, async () => {
          const header = await prkDelete.openFromDraftList(page, n);
          if (!header || header.number !== n) throw new Error(`did not open from the Ruošiamas list`);
          const lot = order?.loadsFrom?.lot || (await page.locator('a', { hasText: /^\s*\d{6}-\d{6}-L\s*$/ }).first().textContent()).trim();
          return amendDraft(page, { lot, bagged: !order?.bulk });
        });
        console.log(`Draft ${n} (${o.plate}): ${done.length ? done.join(' + ') + ' set' : 'already complete'}`);
        results.push({ prk: n, plate: o.plate, set: done });
      } catch (err) {
        console.error(`Draft ${n} (${o.plate}) not amended: ${err.message}`);
        results.push({ prk: n, plate: o.plate, error: err.message });
      }
    }
    res.json({ status: 'ok', results });
  } finally {
    isRunning = false;
  }
});

// Read-only mapping aid: opens one of our drafts from the Ruošiamas list, clicks its Siuntos
// numeris link (e.g. 260924-001330-L) and reports what opens — fields, select options, buttons.
// Nothing is filled or saved.
app.post('/kipis/explore-lot', async (req, res) => {
  const n = String(req.body?.prk || '').trim();
  if (!/^\d{6}-\d{6}-PRK$/.test(n)) return res.status(400).json({ error: 'prk must be a PRK number' });
  if (isRunning) return res.json({ status: 'error', message: 'Already running.' });
  const notReady = await kipisNotReady();
  if (notReady) return res.json({ status: 'error', message: notReady });
  if (!claimKipis()) return res.json({ status: 'error', message: KIPIS_BUSY });
  try {
    const page = getPage();
    const out = await withAutomation(page, async () => {
      await prkDelete.openFromDraftList(page, n);
      const link = page.locator('a', { hasText: /^\s*\d{6}-\d{6}-L\s*$/ }).first();
      const lotText = (await link.textContent()).trim();
      const popupP = page.context().waitForEvent('page', { timeout: 8000 }).catch(() => null);
      await link.click();
      const popup = await popupP;
      const target = popup || page;
      await target.waitForLoadState('networkidle').catch(() => {});
      await target.waitForTimeout(1500);
      // ?tryBag: pick "43, Krepšys" and press this page's Saugoti, then report where it lands
      // (the PRK's own Saugoti is NOT pressed — nothing is kept unless it is).
      if (req.body?.tryBag) {
        const sel = target.locator('[id$=":kr_informacija:pakuotesRusis"]');
        const v = await sel.evaluate(s => { const o = [...s.options].find(x => /^43\s*,\s*krep/i.test(x.textContent.trim())); return o ? o.value : null; });
        await sel.selectOption(v);
        await target.waitForLoadState('networkidle');
        await target.locator('input[type="submit"][value="Saugoti"]:visible').click();
        await target.waitForLoadState('networkidle');
        await target.waitForTimeout(1500);
        const msgs = await target.locator('[class*="rror"], [class*="essage"], font[color="red"], span[style*="red"]')
          .evaluateAll(els => [...new Set(els.filter(e => e.offsetParent).map(e => e.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean))]);
        const header = await prkDelete.readDocHeader(target);
        const stillCargo = await sel.isVisible().catch(() => false);
        return { lot: lotText, afterSave: { title: await target.title(), header, messages: msgs, stillOnCargoLine: stillCargo, packagingNow: stillCargo ? await sel.evaluate(s => s.selectedOptions[0]?.textContent.trim()) : null,
          buttons: (await captureFormState(target)).buttons } };
      }
      const { fields, buttons } = await captureFormState(target);
      const selects = await target.locator('select').evaluateAll(ss => ss.filter(s => s.offsetParent).map(s => ({
        name: s.name, selected: (s.selectedOptions[0]?.textContent || '').trim(),
        options: [...s.options].slice(0, 80).map(o => `${o.value}=${o.textContent.trim()}`),
      })));
      const text = (await target.evaluate(() => document.body ? document.body.innerText : '')).slice(0, 3000);
      return { lot: lotText, newWindow: !!popup, url: target.url(), title: await target.title(), fields, buttons, selects, text };
    });
    res.json({ status: 'ok', ...out });
  } catch (err) {
    res.json({ status: 'error', message: err.message });
  } finally {
    isRunning = false;
  }
});

// Read-only: the HTML around the first element matching ?sel= (up= ancestor levels, default 2),
// for mapping a KIPIS screen without the operator describing it.
// ── KIPIS steps for Claude Code (workflows/*.md), this PC only ────────────────────────────────
// One step per call — open a document by number, click, fill, select, check, press, text — under
// the KIPIS lock and inside withAutomation(), so the Pateikti guard is armed; every click is also
// checked by assertNotPateikti(). Pateikti / Anuliuoti stay human-only (RULES.md). Reading the
// page: GET /kipis/fields.
const isLoopback = ip => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip);
app.post('/dev/kipis/step', async (req, res) => {
  if (!isLoopback(req.socket.remoteAddress)) return res.status(403).json({ status: 'error', message: 'This PC only.' });
  const { action, selector, value, nth = 0, timeout = 15000 } = req.body || {};
  const notReady = await kipisNotReady();
  if (notReady) return res.json({ status: 'error', message: notReady });
  if (!await claimKipisWaiting(30 * 1000)) return res.json({ status: 'error', message: KIPIS_BUSY });
  const page = getPage();
  try {
    const out = await withAutomation(page, async () => {
      if (action === 'open') return { header: await prkDelete.openDocument(page, String(value || '').trim()) };
      if (action === 'text') return { text: (await page.locator(selector || 'body').first().innerText({ timeout })).slice(0, 20000) };
      if (action === 'wait') { await page.waitForLoadState('networkidle', { timeout }); return {}; }
      if (!selector) throw new Error('selector is required');
      const el = page.locator(selector).nth(Number(nth) || 0);
      await el.waitFor({ state: 'visible', timeout });
      if (action === 'click') { await assertNotPateikti(el); await el.click({ timeout }); }
      else if (action === 'fill') { await el.fill(String(value ?? '')); await el.press('Tab'); }
      else if (action === 'select') {
        const v = String(value ?? '');
        const opts = await el.locator('option').evaluateAll(os => os.map(o => ({ value: o.value, text: o.textContent.replace(/\s+/g, ' ').trim() })));
        const hit = opts.find(o => o.text === v || o.value === v) || opts.find(o => o.text.startsWith(v)) || opts.find(o => o.text.includes(v));
        if (!hit) throw new Error(`No option "${v}" (${opts.length} options)`);
        await el.selectOption(hit.value);
      }
      else if (action === 'check') { await el.setChecked(value !== false && value !== 'false'); }
      else if (action === 'press') { await assertNotPateikti(el); await el.press(String(value || 'Enter')); }
      else throw new Error(`Unknown action "${action}"`);
      await page.waitForLoadState('networkidle', { timeout }).catch(() => {});
      return {};
    });
    res.json({ status: 'ok', url: page.url(), ...out });
  } catch (err) {
    res.json({ status: 'error', message: err.message });
  } finally {
    isRunning = false;
  }
});

app.get('/kipis/html', async (req, res) => {
  if (!kipisOpen()) return res.json({ status: 'error', message: KIPIS_CLOSED });
  try {
    const up = Math.min(Number(req.query.up) || 2, 8);
    const html = await getPage().locator(String(req.query.sel || 'body')).first()
      .evaluate((el, n) => { let e = el; for (let i = 0; i < n && e.parentElement; i++) e = e.parentElement; return e.outerHTML; }, up);
    res.json({ status: 'ok', html: html.slice(0, 20000) });
  } catch (err) {
    res.json({ status: 'error', message: err.message });
  }
});

// Read-only look at KIPIS lots: Sekimas → Kroviniai, the Pavadinimas filter, the table rows.
// Only menu navigation and the filter button — never a form action. For checking why a run did
// not find a lot (e.g. a cargo named differently in KIPIS). ?q=keyword, &v=vessel substring.
app.get('/kipis/lots', async (req, res) => {
  const q = String(req.query.q || '').trim();
  const v = String(req.query.v || '').trim().toLowerCase();
  if (!q) return res.status(400).json({ error: 'Missing q' });
  if (isRunning) return res.json({ status: 'error', message: 'Already running. Wait for the current job.' });
  const notReady = await kipisNotReady();
  if (notReady) return res.json({ status: 'error', message: notReady });
  if (!claimKipis()) return res.json({ status: 'error', message: KIPIS_BUSY });
  try {
    const { rows, lotCount, truncated } = await kipisSearch(q);
    const shown = rows
      .filter(r => !v || r.transport.toLowerCase().includes(v))
      .map(({ lot, name, transport, weightKg, lastDoc, dest }) => ({ lot, name, transport, weightKg, lastDoc, dest, ourStorage: isOurStorage(dest) }));
    res.json({ status: 'ok', q, lotCount, truncated, rows: shown });
  } catch (err) {
    res.json({ status: 'error', message: err.message });
  } finally {
    isRunning = false;
  }
});

// ── HELM AG stock ledger (public/stock.html) ─────────────────────────────────
// PortSystem's own copy of the HELM stock report (helmStock.js); Done trucks add their lines.
const helmStock = require('./core/helmStock');
const helmStockRoute = fn => (req, res) => {
  try { res.json({ status: 'ok', ...(fn(req.body || {}, req) || {}) }); }
  catch (err) { res.status(400).json({ status: 'error', message: err.message }); }
};
// A Done line's Loading Date becomes the day its release's CMR batch email went out (cmrBatches.js).
// The page waits at most a few seconds for the mailbox; a slow one is caught up next time.
const cmrBatchScan = (ms = 8000) => Promise.race([require('./core/cmrBatches').scan(), new Promise(r => setTimeout(r, ms))]);
app.get('/helm-stock/data', async (req, res) => { await cmrBatchScan(); res.json(helmStock.summary()); });
app.get('/helm-stock/block/:id', helmStockRoute((b, req) => ({ lines: helmStock.blockLines(req.params.id) })));
app.post('/helm-stock/assign', helmStockRoute(b => { helmStock.assignPending(b.orderId, b.blockId, b.netKg); }));
app.post('/helm-stock/dismiss', helmStockRoute(b => { helmStock.dismissPending(b.orderId); }));
app.post('/helm-stock/line/update', helmStockRoute(b => { helmStock.updateLine(b.blockId, b.lineId, b.fields || {}); }));
app.post('/helm-stock/line/delete', helmStockRoute(b => { helmStock.deleteLine(b.blockId, b.lineId); }));
app.post('/helm-stock/block/add', helmStockRoute(b => ({ id: helmStock.addBlock(b) })));
app.post('/helm-stock/block/update', helmStockRoute(b => { helmStock.updateBlock(b.id, b); }));
app.get('/helm-stock/export.xlsx', async (req, res) => {
  try {
    await cmrBatchScan(20000);
    const buf = await require('./core/helmStockExcel').writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="HELM AG STOCK REPORT BULK+BB ${todayString()}.xlsx"`);
    res.send(Buffer.from(buf));
  } catch (err) {
    res.status(500).send(`Could not build the stock report: ${err.message}`);
  }
});

// ── Lots & owners page (public/lots.html) ────────────────────────────────────
// Which owner each KIPIS lot belongs to, and which buyer / own cargo each ordering company loads
// (owners.js, lotRegistry.js). Everything here can be changed by hand at any time.
app.get('/lots/data', async (req, res) => {
  const cfg = owners.loadConfig();
  const warnings = [];
  let stock = [], releases = [];
  try { stock = await fetchStockRows(); } catch (err) { warnings.push(`Stock reports unreachable — no owner suggestions (${err.message})`); }
  try { releases = await owners.fetchReleases(); } catch (err) { warnings.push(`Release lists unreachable (${err.message})`); }

  const selfLoaders = Object.entries(cfg.companies).filter(([, c]) => c.selfLoader).map(([name]) => name);
  // Vessels in a stock or release list are the ones orders load from; lots on other vessels (old
  // leftovers a search turned up) are shown apart and do not count as needing the operator.
  const listed = new Set([...stock, ...releases].map(r => r.vessel.toLowerCase()));
  const byVessel = new Map();
  for (const l of lotRegistry.listLots()) {
    if (!byVessel.has(l.vessel)) byVessel.set(l.vessel, []);
    byVessel.get(l.vessel).push(l);
  }
  const vessels = [...byVessel.entries()].map(([vessel, lots]) => {
    const suggested = lotRegistry.suggestOwners(lots, stock, cfg.sellers, selfLoaders);
    const rows = lots
      .map(l => ({ ...l, suggested: suggested.get(l.lot) || '' }))
      .sort((a, b) => a.lot.localeCompare(b.lot));
    return {
      vessel,
      listed: listed.has(String(vessel).toLowerCase()),
      lots: rows,
      unconfirmed: rows.filter(l => !l.confirmedAt).length,
      seenAt: rows.reduce((m, l) => (l.seenAt > m ? l.seenAt : m), ''),
    };
  }).sort((a, b) => b.listed - a.listed || (b.unconfirmed > 0) - (a.unconfirmed > 0) || b.seenAt.localeCompare(a.seenAt));

  // Every company with a real order today, plus every company with a setting. Orders still
  // waiting for the sender's confirmation, and cancelled ones (blocked / rejected senders), do not
  // count: a container email from MSC (a logistics company, blocked) put MSC on this list as a
  // "company to set" (operator, 2026-11-10) — a mistakenly grabbed email must never land here.
  const REAL_ORDER_STATES = new Set(['ready', 'filing', 'drafted', 'submitted', 'verified', 'gate_pass_ordered', 'to_print', 'done', 'failed']);
  const companyNames = new Set(Object.keys(cfg.companies));
  for (const o of orderStore.listOrders()) {
    if (!REAL_ORDER_STATES.has(o.state)) continue;
    const c = senderCompanies.deriveCompany(o.email?.from || '');
    if (c) companyNames.add(c);
  }
  const companies = [...companyNames].sort().map(company => {
    const { buyer, auto } = owners.buyerFor(company, releases);
    return { company, buyer, auto, seller: owners.sellerFor(company), selfLoader: owners.isSelfLoader(company), receiverCountry: owners.receiverCountryFor(company), notBuyer: owners.isNotBuyer(company) };
  });

  res.json({
    vessels,
    owners: [...cfg.sellers.map(s => s.name), ...selfLoaders],
    sellers: cfg.sellers.map(s => s.name),
    companies,
    buyers: [...new Set(releases.map(r => r.buyer))].sort(),
    releases,
    stockVessels: [...new Set(stock.map(r => r.vessel).filter(Boolean))].sort(),
    warnings,
    attention: {
      lots:      vessels.filter(v => v.listed).reduce((n, v) => n + v.unconfirmed, 0),
      companies: companies.filter(c => !c.buyer && !c.seller && !c.selfLoader && !c.notBuyer).length,
    },
  });
});

// { lots: [{ lot, owner, priority }] } — confirms (or changes) owners and loading-order overrides.
app.post('/lots/confirm', (req, res) => {
  try {
    lotRegistry.confirmLots(Array.isArray(req.body?.lots) ? req.body.lots : []);
    res.json({ status: 'ok', requeued: requeueLotStops('lot owner confirmed') });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/lots/company', (req, res) => {
  try {
    const { company, buyer, seller, selfLoader, receiverCountry } = req.body || {};
    const setting = owners.setCompany(company, { buyer, seller, selfLoader, receiverCountry });
    res.json({ status: 'ok', setting, requeued: requeueLotStops('company settings saved') });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/lots/company/not-buyer', (req, res) => {
  try {
    owners.setNotBuyer(req.body?.company, !!req.body?.notBuyer);
    res.json({ status: 'ok' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Our own release book (releaseBook.js): add / change a release by hand, set its vessel, remove it.
app.post('/releases/save', (req, res) => {
  try {
    const b = req.body || {};
    const r = require('./core/releaseBook').saveRelease({
      nr: b.nr, seller: b.seller, buyer: b.buyer, product: b.product,
      quantityKg: b.quantityT !== undefined && b.quantityT !== '' ? Number(String(b.quantityT).replace(',', '.')) * 1000 : undefined,
      bulk: b.bulk, vessel: b.vessel,
    });
    res.json({ status: 'ok', release: r, requeued: requeueLotStops('release saved') });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});
app.post('/releases/remove', (req, res) => {
  require('./core/releaseBook').removeRelease(String(req.body?.nr || ''));
  res.json({ status: 'ok' });
});

app.post('/lots/remove', (req, res) => {
  const { lot } = req.body || {};
  if (!lot) return res.status(400).json({ error: 'Missing lot' });
  res.json({ status: lotRegistry.removeLot(lot) ? 'ok' : 'not_found' });
});

// Reads KIPIS for a cargo word and adds every lot in our storage to the registry — e.g. when a
// vessel is delivered, before its first order. Read-only in KIPIS.
app.post('/lots/scan', async (req, res) => {
  const q = String(req.body?.q || '').trim();
  if (!q) return res.status(400).json({ error: 'Missing cargo word' });
  if (isRunning) return res.json({ status: 'error', message: 'Already running. Wait for the current job.' });
  const notReady = await kipisNotReady();
  if (notReady) return res.json({ status: 'error', message: notReady });
  if (!claimKipis()) return res.json({ status: 'error', message: KIPIS_BUSY });
  try {
    const { rows, truncated } = await kipisSearch(q);
    if (truncated) return res.json({ status: 'error', message: `"${q}" matches over 500 lots in KIPIS — use a more specific word` });
    // "Laivas ULSAN 1078092, Maršalo s." → ULSAN (the IMO number ends the name)
    const vesselOf = t => ((String(t).match(/^Laivas\s+(.+?)\s+\d{7}\b/i) || [])[1] || '').trim();
    const loading  = lot => rows.filter(r => r.lot === lot && /autotransportas|vagonai/i.test(r.dest)).length;
    const seen = rows
      .filter(r => isOurStorage(r.dest) && vesselOf(r.transport))
      .map(r => ({ lot: r.lot, vessel: vesselOf(r.transport), name: r.name, weightKg: r.weightKg, trucksLoading: loading(r.lot) }));
    lotRegistry.recordSeen(seen);
    res.json({ status: 'ok', lots: new Set(seen.map(s => s.lot)).size, vessels: [...new Set(seen.map(s => s.vessel))] });
  } catch (err) {
    res.json({ status: 'error', message: err.message });
  } finally {
    isRunning = false;
  }
});

// Manual override: operator marks an order done directly, bypassing PRK filing.
// S80 (owner, 2026-12-03: "when I press DONE on plates that have no weight or PRK connected it
// needs to search for it in KIPIS and then tie them", OAN897//OP577 of 02.12): Mark done first
// looks the truck up in KIPIS's PRK list (yesterday–today, read-only), ties the PRK it finds
// (listedPrkFor — the same match the desk uses, so another trip's PRK is not taken) and reads the
// weight from the PRK's PDF when a person filed it. Then the truck is closed — after the tie, so the
// HELM ledger's Done line gets the weight. KIPIS closed, busy past 60 s or no PRK found: the truck
// is still closed, and the answer says why nothing was tied.
const hasWeight = o => Number(o.loadedKg) > 0 || Number(o.prkFacts?.grossKg) > 0 || Number(o.loadsFrom?.grossKg) > 0
  || (!o.bulk && Number(o.grossWeight) > 0);
async function tieFromKipis(order) {
  const needPrk = !order.docs?.PRK?.number;
  if (!needPrk && hasWeight(order)) return null;
  const notReady = await kipisNotReady();
  if (notReady) return { why: notReady };
  if (!await claimKipisWaiting(60 * 1000)) return { why: KIPIS_BUSY };
  try {
    const page = getPage();
    let found = null;
    if (needPrk) {
      const listed = await readPrkList(page, { full: true });
      found = listedPrkFor(order, listed);
      if (!found) return { why: `no PRK for ${order.plate} in KIPIS (yesterday–today) that is not another trip's` };
      const status = String(found.status || '').split('\n')[0].trim();
      orderStore.attachDocument(order.id, { type: 'PRK', number: found.number, status }, { actor: 'kipis' });
      console.log(`Mark done: ${order.plate} (${order.id}) tied to ${found.number} (${status}) from KIPIS`);
    }
    const o = orderStore.getOrder(order.id);
    if (!hasWeight(o) && needsPrkFacts(o)) {
      const number = o.docs.PRK.number;
      const pdf = await withAutomation(page, () => prkPdf.fetchPrkPdf(page, number));
      dispatchPdfs.set(o.id, { number, filename: pdf.filename, buffer: pdf.buffer });
      orderStore.setPrkPdfFetched(o.id, number);
      await readPrkFacts(o, pdf.buffer);
    }
    const after = orderStore.getOrder(order.id);
    return { prk: after.docs?.PRK?.number || null, status: after.docs?.PRK?.status || null,
      kg: Number(after.loadedKg) || Number(after.prkFacts?.grossKg) || Number(after.grossWeight) || null,
      ...(hasWeight(after) ? {} : { why: `no weight found in PRK ${after.docs?.PRK?.number || ''} — enter it by hand` }) };
  } catch (err) {
    console.error(`Mark done: KIPIS lookup for ${order.plate} failed:`, err.message);
    return { why: `KIPIS lookup failed: ${err.message.split('\n')[0]}` };
  } finally {
    isRunning = false;
  }
}

app.post('/order/mark-done', async (req, res) => {
  const { id } = req.body;
  if (!id) return res.status(400).json({ error: 'Missing id' });
  const order = orderStore.getOrder(id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  const tie = (order.state === 'done' || order.state === 'cancelled') ? null : await tieFromKipis(order);
  // The done list blocks a second PRK for the plate today — not for a truck from yesterday.
  if (orderStore.dateOf(id) === todayString()) markDone(order.plate);
  orderStore.setState(id, 'done', { actor: 'operator', detail: `marked done manually${tie?.why ? ` — not tied from KIPIS: ${tie.why}` : ''}` });
  res.json({ status: 'ok', tie });
});

// S80: a truck already closed with no PRK or weight (closed before S80) — the same lookup, from
// its window. It stays done.
app.post('/order/tie-kipis', async (req, res) => {
  const order = req.body?.id && orderStore.getOrder(String(req.body.id));
  if (!order) return res.status(404).json({ error: 'Order not found' });
  const tie = await tieFromKipis(order);
  res.json({ status: 'ok', tie });
});

// A truck that is not a real order (an email read as one by mistake — NDR243, "didmaišiai 5
// paletės", 2026-11-11) leaves the desk as cancelled. It is not created again: the Excel sync skips
// a plate with any record today, and a repeat of the same email thread finds this closed record.
// KIPIS is not touched — a PortSystem draft, if any, goes with the draft cleanup.
app.post('/order/cancel', (req, res) => {
  const order = req.body?.id && orderStore.getOrder(String(req.body.id));
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (orderStore.CLOSED_STATES.includes(order.state)) return res.json({ status: 'error', message: `${order.plate} is already ${order.state}` });
  if (order.state === 'filing') return res.json({ status: 'error', message: `${order.plate} is being filed in KIPIS right now — try again in a minute` });
  orderStore.setState(order.id, 'cancelled', { actor: 'operator', detail: 'cancelled by hand — not a real truck order' });
  console.log(`Order cancelled by hand: ${order.plate} (${order.id})`);
  // S78: a duplicate whose PRK is already submitted hands it to the record of the same truck left.
  const handed = orderStore.handPrkToTwin(order.id);
  if (handed.twin) console.log(`PRK ${handed.twin.docs.PRK.number} handed to ${handed.twin.id} (${handed.twin.plate})`);
  res.json({ status: 'ok', handedTo: handed.twin?.id || null });
});

app.post('/refresh-cargo', (req, res) => {
  try {
    const updated = refreshCargo();
    console.log(`Cargo refresh: ${updated} row(s) updated`);
    res.json({ status: 'ok', updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// An order's own email: the email store of its day (by message id — the store is keyed by plate and
// a later email for the same truck replaces that entry), else read from the mailbox by its id.
// 85 trucks of the previous two days showed "not stored" when only today's store was searched
// by plate (2026-11-12). Null for a truck from KIPIS (no email) or an email no longer in the inbox.
async function orderEmail(order) {
  const id = order.email?.messageId;
  if (!id || order.email?.from === 'KIPIS' || /^kipis:/.test(id)) return null;
  const stored = findByMessageId(id, orderStore.dateOf(order.id));
  if (stored) return stored;
  if (!/^\d+$/.test(String(id))) return null;
  try { return await fetchMessage(id); } catch { return null; }
}

app.get('/order-email', async (req, res) => {
  const { plate, id } = req.query;
  const order = id && orderStore.getOrder(String(id));
  if (order) {
    if (order.email?.from === 'KIPIS') return res.status(404).json({ error: 'This truck came from KIPIS — a PRK a person made there; it has no email.' });
    const data = await orderEmail(order);
    if (!data) return res.status(404).json({ error: 'The source email is not stored for this truck.' });
    return res.json(data);
  }
  if (!plate) return res.status(400).json({ error: 'Missing plate' });
  const data = getEmailData(plate);
  if (!data) return res.status(404).json({ error: 'No email data for this plate' });
  res.json(data);
});

// The release on the waybill (owner, 2026-11-11). GET /order/releases: the order's possible
// releases and, for each PDF attachment of its email, the release it already shows (if any).
// GET /order/waybill: that PDF ready to print — with the chosen release added, or unchanged when
// it already shows one. In memory only; nothing is saved on the PC.
const releaseStamp = require('./core/releaseStamp');
app.get('/order/releases', async (req, res) => {
  const { id, messageId } = req.query;
  const order = id && orderStore.getOrder(String(id));
  if (!order) return res.status(404).json({ error: 'Order not found' });
  try {
    const { own, releases } = await releaseStamp.releasesFor(order);
    const checks = {};
    for (const a of String(req.query.attachments || '').split('|').filter(x => /\.pdf$/i.test(x))) {
      try {
        const found = await releaseStamp.checkWaybill(await fetchAttachmentBytes(messageId, a), releases);
        checks[a] = found ? found.id : null;
      } catch (err) { checks[a] = { error: err.message }; }
    }
    res.json({ status: 'ok', own, releases: releases.map(r => ({ id: r.id, text: r.text, vessel: r.vessel, remainingKg: r.remainingKg })), checks });
  } catch (err) {
    res.json({ status: 'error', message: err.message });
  }
});

app.get('/order/waybill', async (req, res) => {
  const { id, messageId, attachmentId, release } = req.query;
  const order = id && orderStore.getOrder(String(id));
  if (!order) return res.status(404).send('Order not found');
  if (!messageId || !/\.pdf$/i.test(String(attachmentId || ''))) return res.status(400).send('A PDF attachment is needed');
  try {
    const { releases } = await releaseStamp.releasesFor(order);
    const r = await releaseStamp.prepareWaybill(await fetchAttachmentBytes(messageId, attachmentId), releases, String(release || ''));
    if (r.stamped) console.log(`Waybill: ${order.plate} ${attachmentId} — ${r.stamped.text} added for printing`);
    const safe = String(attachmentId).replace(/[^a-zA-Z0-9._-]/g, '_');
    res.setHeader('Content-Disposition', `inline; filename="${safe}"`);
    res.type('application/pdf').send(r.buffer);
  } catch (err) {
    res.status(500).send(`Could not prepare the waybill: ${err.message}`);
  }
});

// CMRs printed by PortSystem instead of Avilda (ROADMAP S28). GET /cmr/draft: every box
// pre-filled for the operator to check. POST /cmr/print: the PDF, a register line, and the
// confirmed parties remembered (per release; per company for own cargo). The register and a
// reprint of any CMR by its number. PDFs are made in memory and shown for printing.
const cmr = require('./core/cmr');
app.get('/cmr/draft', async (req, res) => {
  const order = req.query.id && orderStore.getOrder(String(req.query.id));
  if (!order) return res.status(404).json({ error: 'Order not found' });
  try {
    // The place of delivery is in the email or on the važtaraštis attached to it — for every
    // truck (S55; it was own cargo only). Read here when intake did not store one on the order.
    // The email text is read for every truck: box 20 takes its "Reiso Nr. / Shipment No." line.
    const email = (await orderEmail(order)) || {};
    let extraText = email.body || '';
    if (!order.unloading && !cmr.deliveryFromText(extraText)) {
      const { PDFParse } = require('pdf-parse');
      for (const a of (email.attachments || []).filter(x => /\.pdf$/i.test(x.filename || x.attachmentId || ''))) {
        try { extraText += '\n' + (await new PDFParse({ data: await fetchAttachmentBytes(email.messageId, a.attachmentId) }).getText()).text; } catch { /* the operator types it */ }
      }
    }
    res.json({ status: 'ok', ...(await cmr.draftFor(order, { releaseId: req.query.release, date: orderStore.dateOf(order.id), extraText })) });
  } catch (err) {
    res.json({ status: 'error', message: err.message });
  }
});

app.post('/cmr/print', async (req, res) => {
  const { id, key, releaseId, terminal, remember } = req.body || {};
  const order = id && orderStore.getOrder(String(id));
  if (!order) return res.status(404).json({ error: 'Order not found' });
  const c = req.body.cmr || {};
  const str = v => String(v ?? '').slice(0, 200);
  const lines = a => [...(Array.isArray(a) ? a : []), '', '', '', ''].slice(0, 4).map(str);
  const data = {
    number: str(c.number), sender: lines(c.sender), consignee: lines(c.consignee), carrier: lines(c.carrier),
    delivery: { place: str(c.delivery?.place), address: str(c.delivery?.address), extra: str(c.delivery?.extra) },
    loading: { place: str(c.loading?.place), address: str(c.loading?.address), date: str(c.loading?.date) },
    reservations: (Array.isArray(c.reservations) ? c.reservations : []).slice(0, 3).map(str),
    documents: str(c.documents),
    goods: (Array.isArray(c.goods) ? c.goods : []).slice(0, 10).map((g, i) => ({ text: str(g.text ?? g), indent: i > 0 })),
    statNo: str(c.statNo), grossKg: str(c.grossKg),
    weights: (Array.isArray(c.weights) ? c.weights : []).slice(0, 4)
      .map(w => ({ release: str(w?.release).trim().slice(0, 30), kg: str(w?.kg).replace(/\s+/g, '') }))
      .filter(w => w.release || w.kg),
    instructions: (Array.isArray(c.instructions) ? c.instructions : []).slice(0, 3).map(str),
    special: str(c.special),
    establishedIn: str(c.establishedIn), date: str(c.date), driver: str(c.driver), plates: str(c.plates),
  };
  if (!data.number) return res.status(400).json({ error: 'The CMR needs a number' });
  if (cmr.register().some(r => r.number === data.number)) return res.status(400).json({ error: `CMR ${data.number} was already printed — use another number or print it again from the register` });
  if (data.weights.length) {
    if (data.weights.length < 2) return res.status(400).json({ error: 'Weight per release: give two lines (release and kg), or none' });
    if (data.weights.some(w => !w.release || !/^\d+$/.test(w.kg) || !(Number(w.kg) > 0))) return res.status(400).json({ error: 'Weight per release: each line is a release number and a weight in whole kg, e.g. 291568 3200' });
    const sum = data.weights.reduce((s, w) => s + Number(w.kg), 0);
    if (String(sum) !== data.grossKg.replace(/\s+/g, '')) return res.status(400).json({ error: `Weight per release adds up to ${sum} kg, box 11 says ${data.grossKg || 'nothing'} — make them agree` });
  }
  try {
    const term = ['kkt', 'roro'].includes(terminal) ? terminal : null;
    const { pdf } = await cmr.issue({ order, key: str(key), releaseId: releaseId ? str(releaseId) : null, terminal: term, cmr: data, remember: remember !== false });
    console.log(`CMR ${data.number} printed for ${order.plate}${data.weights.length ? ` — ${data.weights.map(w => `${w.release}: ${w.kg} kg`).join(', ')}` : ''}`);
    // A Done truck's HELM stock line(s) follow the CMR: its number, one line per release.
    try { require('./core/helmStock').followCmr(order); } catch (err) { console.warn(`HELM stock: lines for ${order.plate} not updated from CMR ${data.number}: ${err.message}`); }
    // The CMR alone, 1 copy (owner, 2026-11-17): the PRK prints from the Print step / Print pack.
    await sendPack(res, order, pdf, term, 'transport');
  } catch (err) {
    res.status(500).json({ error: `CMR not made: ${err.message}` });
  }
});

// The truck log (owner, 2026-11-11: "the whole log of trucks we are doing", kept for a year): every
// order in the day files between two dates, with its PRK, dispatch email, CMRs and history. Read
// straight from data/orders_state_<date>.json — nothing is copied; those files are never deleted.
app.get('/log', (req, res) => {
  const day = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? String(s) : null;
  const to = day(req.query.to) || todayString();
  const from = day(req.query.from) || to;
  if (from > to) return res.status(400).json({ error: 'from is after to' });
  if ((new Date(to) - new Date(from)) / 86400000 > 366) return res.status(400).json({ error: 'At most one year at a time' });
  const cmrsBy = new Map();
  for (const r of cmr.register()) cmrsBy.set(r.orderId, [...(cmrsBy.get(r.orderId) || []), r.number]);
  const dataDir = path.join(__dirname, '../data');
  const days = require('fs').readdirSync(dataDir).map(f => (f.match(/^orders_state_(\d{4}-\d{2}-\d{2})\.json$/) || [])[1]).filter(d => d && d >= from && d <= to).sort().reverse();
  const rows = [];
  for (const d of days) {
    for (const o of orderStore.listOrders(d)) {
      if (o.state === 'needs_human' && !o.docs?.PRK) continue;
      rows.push({
        date: d, id: o.id, plate: o.plate, company: senderCompanies.deriveCompany(o.email?.from || ''),
        cargo: o.cargo || '', weight: o.weight || '', grossWeight: o.grossWeight || '', bulk: !!o.bulk, state: o.state,
        vessel: o.loadsFrom?.vessel || '', lot: o.loadsFrom?.lot || '',
        prk: o.docs?.PRK?.number || '', prkStatus: o.docs?.PRK?.status || '',
        emailAt: o.dispatchSent?.at || '', emailTo: o.dispatchSent?.terminal || '',
        cmrs: cmrsBy.get(o.id) || [], subject: o.email?.subject || '', created: o.createdAt, updated: o.updatedAt,
        history: (o.history || []).map(h => ({ at: h.at, actor: h.actor, detail: h.detail || h.action })),
      });
    }
  }
  res.json({ from, to, rows });
});

// The truck's print pack again (its latest CMR, if any, and its PRK).
app.get('/order/print-pack', async (req, res) => {
  const order = req.query.id && orderStore.getOrder(String(req.query.id));
  if (!order) return res.status(404).send('Order not found');
  const last = cmr.forOrder(order.id)[0];
  const cmrPdf = last ? await cmr.reprint(last.number) : null;
  const terminal = last?.terminal || require('./core/terminals').terminalFor({ vessel: order.loadsFrom?.vessel || '', cargo: order.cargo });
  const part = ['transport', 'prk'].includes(req.query.part) ? req.query.part : null;
  // doc (owner, 2026-11-24: "for trucks with several Vaztarastis/CMR rather open them in two
  // separate tabs"): one transport document by its index, for its own tab.
  const doc = part === 'transport' && /^\d+$/.test(String(req.query.doc ?? '')) ? Number(req.query.doc) : null;
  try { await sendPack(res, order, cmrPdf, terminal, part, doc); } catch (err) { res.status(500).send(`Could not make the print pack: ${err.message}`); }
});

// The Print step: the operator opened the print pack from it → printed, and the truck is done.
app.post('/order/printed', (req, res) => {
  const order = req.body?.id && orderStore.getOrder(String(req.body.id));
  if (!order) return res.status(404).json({ error: 'Order not found' });
  const part = ['transport', 'prk'].includes(req.body.part) ? req.body.part : null;
  const after = orderStore.setPrinted(order.id, { what: String(req.body.what || '').slice(0, 200) || 'print pack opened', part });
  res.json({ status: 'ok', printed: !!after?.printedAt, done: after?.state === 'done', parts: after?.printedParts || [] });
});

// The CMRs printed for one truck (its window lists them).
app.get('/order/cmrs', (req, res) => {
  res.json({ cmrs: cmr.forOrder(String(req.query.id || '')).map(({ cmr: c, ...r }) => r) });
});

app.get('/cmr/register', (req, res) => {
  res.json({ cmrs: cmr.register().reverse().slice(0, 300).map(({ cmr: c, ...r }) => r) });
});

app.get('/cmr/pdf', async (req, res) => {
  const pdf = await cmr.reprint(String(req.query.number || ''));
  if (!pdf) return res.status(404).send('No CMR with that number in the register');
  res.setHeader('Content-Disposition', `inline; filename="CMR ${String(req.query.number).replace(/[^\w-]/g, '_')}.pdf"`);
  res.type('application/pdf').send(pdf);
});

const ATTACHMENT_CONTENT_TYPES = {
  pdf:  'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls:  'application/vnd.ms-excel',
};

app.get('/download-attachment', async (req, res) => {
  const { messageId, attachmentId, filename } = req.query;
  if (!messageId || !attachmentId) return res.status(400).json({ error: 'Missing params' });
  try {
    const buffer = await fetchAttachmentBytes(messageId, attachmentId);
    const safe = (filename || 'attachment').replace(/[^a-zA-Z0-9._-]/g, '_');
    const ext  = safe.split('.').pop().toLowerCase();
    res.setHeader('Content-Disposition', `inline; filename="${safe}"`);
    res.setHeader('Content-Type', ATTACHMENT_CONTENT_TYPES[ext] || 'application/octet-stream');
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// S57: new plates from the truck's window. The order, its row in the orders Excel (the PRK filler
// reads the plates from it) and the email stored under the plate all move to the new plates.
app.post('/order/plate', async (req, res) => {
  const { id, plate } = req.body || {};
  if (!id) return res.status(400).json({ error: 'Missing order id' });
  const r = require('./core/plateChange').applyPlateChange(String(id), plate, { actor: 'operator' });
  if (r.error) return res.json({ status: 'error', message: r.error });
  if (r.unchanged) return res.json({ status: 'ok', plate: r.order.plate, unchanged: true });
  const requeued = !!orderStore.requeue(r.order.id, { actor: 'operator', detail: 'plates corrected — filing again' });
  if (requeued) setTimeout(() => autoRound('order fixed', OPERATOR_ACTION_QUIET_MS).catch(err => console.error('Auto round:', err.message)), 1000);
  // S59: our draft carries the old plates — correct it in KIPIS now (the operator waits for it).
  const amend = r.needsAmend ? await processPlateAmends({ only: r.order.id, quietMs: OPERATOR_ACTION_QUIET_MS }) : null;
  res.json({ status: 'ok', plate: r.order.plate, old: r.old, inExcel: r.inExcel, requeued, amend: amend && amend[0] || null });
});

// S59: PRK drafts whose truck got new plates (order.plateAmend without an error) are corrected in
// KIPIS — our own Ruošiamas drafts only, opened from the Ruošiamas list. Called right after a
// change and on every shift tick, so one that met a busy KIPIS is done on the next free minute.
// Returns [{ id, plate, prk, ok, detail }] for the ones tried; a busy / blocked KIPIS → [].
async function processPlateAmends({ only = null, quietMs = OPERATOR_QUIET_MS } = {}) {
  const todo = orderStore.workDays().flatMap(d => orderStore.listOrders(d))
    .filter(o => o.plateAmend && !o.plateAmend.error && (!only || o.id === only));
  if (!todo.length) return [];
  const blocked = await autoBlocked(quietMs);
  if (blocked) {
    console.log(`PRK plate correction waits: ${todo.map(o => `${o.plate} ${o.plateAmend.prk}`).join(', ')} — ${blocked}`);
    return [{ id: todo[0].id, waiting: blocked }];
  }
  if (!claimKipis()) return [{ id: todo[0].id, waiting: KIPIS_BUSY }];
  const out = [];
  try {
    const page = getPage();
    const { setTransportPlates } = require('../KIPIS_skills/PRK/navigateToCargo');
    for (const o of todo) {
      const n = o.plateAmend.prk;
      try {
        if (o.docs?.PRK?.number !== n || !/^ruošiamas/i.test(o.docs.PRK.status || '')) throw new Error(`the truck's PRK is now ${o.docs?.PRK?.number || 'none'} (${o.docs?.PRK?.status || '-'}) — not ${n} Ruošiamas`);
        const r = await withAutomation(page, async () => {
          const header = await prkDelete.openFromDraftList(page, n);
          if (!header || header.number !== n || !/^ruošiamas/i.test(header.status || '')) throw new Error(`${n} did not open as a Ruošiamas draft from the list`);
          return setTransportPlates(page, n, o.plate);
        });
        const detail = r.unchanged ? `PRK ${n} already carries ${r.after[0]}` : `PRK ${n} plates corrected in KIPIS: ${r.before.join(', ') || '(none)'} → ${r.after[0]} (saved, Ruošiamas)`;
        orderStore.plateAmendResult(o.id, { ok: true, detail });
        console.log(detail);
        out.push({ id: o.id, plate: o.plate, prk: n, ok: true, detail });
      } catch (err) {
        const detail = `PRK ${n} plates NOT corrected in KIPIS (${o.plate}): ${err.message}`;
        orderStore.plateAmendResult(o.id, { ok: false, detail });
        console.error(detail);
        out.push({ id: o.id, plate: o.plate, prk: n, ok: false, detail });
      }
    }
  } finally {
    isRunning = false;
  }
  return out;
}

// S62: PRK drafts whose truck got another weight (order.weightAmend without an error) are
// corrected in KIPIS — our own Ruošiamas drafts only, opened from the Ruošiamas list; the weight
// is worked out again from the order at that moment. Same shape as processPlateAmends.
async function processWeightAmends({ only = null, quietMs = OPERATOR_QUIET_MS } = {}) {
  const todo = orderStore.workDays().flatMap(d => orderStore.listOrders(d))
    .filter(o => o.weightAmend && !o.weightAmend.error && (!only || o.id === only));
  if (!todo.length) return [];
  const blocked = await autoBlocked(quietMs);
  if (blocked) {
    console.log(`PRK weight correction waits: ${todo.map(o => `${o.plate} ${o.weightAmend.prk}`).join(', ')} — ${blocked}`);
    return [{ id: todo[0].id, waiting: blocked }];
  }
  if (!claimKipis()) return [{ id: todo[0].id, waiting: KIPIS_BUSY }];
  const out = [];
  try {
    const page = getPage();
    const { setDraftWeight, draftWeights } = require('../KIPIS_skills/PRK/navigateToCargo');
    for (const o of todo) {
      const n = o.weightAmend.prk;
      try {
        if (o.docs?.PRK?.number !== n || !/^ruošiamas/i.test(o.docs.PRK.status || '')) throw new Error(`the truck's PRK is now ${o.docs?.PRK?.number || 'none'} (${o.docs?.PRK?.status || '-'}) — not ${n} Ruošiamas`);
        const w = draftWeights(o);
        if (!w) throw new Error('the order has no weight');
        const r = await withAutomation(page, async () => {
          const header = await prkDelete.openFromDraftList(page, n);
          if (!header || header.number !== n || !/^ruošiamas/i.test(header.status || '')) throw new Error(`${n} did not open as a Ruošiamas draft from the list`);
          return setDraftWeight(page, n, w);
        });
        const now = `gross ${w.total} kg${w.bagged ? `, ${w.bags} bags` : ''}`;
        const detail = r.unchanged ? `PRK ${n} already carries ${now}` : `PRK ${n} weight corrected in KIPIS: gross ${r.before.total} kg${w.bagged ? `, ${r.before.bags || 0} bags` : ''} → ${now} (saved, Ruošiamas)`;
        orderStore.weightAmendResult(o.id, { ok: true, detail, grossKg: w.total });
        console.log(detail);
        out.push({ id: o.id, plate: o.plate, prk: n, ok: true, detail });
      } catch (err) {
        const detail = `PRK ${n} weight NOT corrected in KIPIS (${o.plate}): ${require('./core/logScrub').shortMessage(err)}`;
        orderStore.weightAmendResult(o.id, { ok: false, detail });
        console.error(detail);
        out.push({ id: o.id, plate: o.plate, prk: n, ok: false, detail });
      }
    }
  } finally {
    isRunning = false;
  }
  return out;
}

app.post('/set-cargo', async (req, res) => {
  const { plate, id, cargo, weight, bulk, grossWeight } = req.body;
  if (!plate) return res.status(400).json({ error: 'Missing plate' });
  if (cargo === undefined && weight === undefined && typeof bulk !== 'boolean' && grossWeight === undefined) {
    return res.status(400).json({ error: 'Nothing to update' });
  }
  try {
    let resolvedCargo, resolvedVessel = '';
    const fields = {};
    // The cargo is kept exactly as the operator typed it. It used to be replaced by the cargo
    // list's name for it — "Amonio sulfatas (600) gran." became "Gran AS" (MML743//SN216,
    // 2026-11-10), losing the bag size and taking a bulk-sounding name. The list is now only
    // asked for the vessel hint shown after saving.
    if (cargo !== undefined) {
      const match    = findCargoInText(cargo);
      resolvedCargo  = cargo;
      resolvedVessel = match ? match.vessel : '';
      fields.cargo   = cargo;
    }
    if (weight !== undefined) fields.weight = weight;
    if (typeof bulk === 'boolean') fields.bulk = bulk;
    // '' clears it — then the PRK computes it (weight + 1 kg per bag).
    if (grossWeight !== undefined) fields.grossWeight = String(grossWeight).trim();

    // A truck of an earlier day is not in today's orders Excel: its own record is updated (owner,
    // 2026-11-20 — EZV710//DJ700 from 19.11 could not be corrected). The PRK filler reads only
    // today's Excel, so nothing else needs it.
    const own = id && orderStore.getOrder(String(id));
    const earlier = own && orderStore.dateOf(own.id) < todayString();
    // S64c: a truck of a later day — its row in that day's Excel (the filer reads it), then its record below.
    const later = own && orderStore.isFuture(own.id) ? orderStore.dateOf(own.id) : undefined;
    const updated = earlier ? !!orderStore.updateOrderFields(own.id, fields) : updateOrderFields(plate, fields, later);
    if (updated && earlier) console.log(`Manual order edit: ${plate} (${own.id}, ${orderStore.dateOf(own.id)}) — ${JSON.stringify(fields)}`);
    else if (updated) {
      console.log(`Manual order edit: ${plate} →${resolvedCargo ? ' ' + resolvedCargo : ''}${weight !== undefined ? ' ' + weight + 'kg' : ''}${grossWeight !== undefined ? ' gross ' + grossWeight + 'kg' : ''}${bulk ? ' [BULK]' : ''}`);
      if (id) orderStore.updateOrderFields(id, fields);
    }
    // A15: a truck that stopped for something in the order goes back in line once it is fixed —
    // no second click. Never one that failed after Saugoti or already has a PRK.
    const requeued = !!(updated && id && orderStore.requeue(id, { actor: 'operator', detail: 'order fixed — filing again' }));
    if (requeued) setTimeout(() => autoRound('order fixed', OPERATOR_ACTION_QUIET_MS).catch(err => console.error('Auto round:', err.message)), 1000);
    // S62: the truck already has a PRK and the weight it was saved with is no longer the order's
    // — our own Ruošiamas draft is corrected in KIPIS now (the operator waits for the result).
    let amend = null;
    const after = updated && id ? orderStore.getOrder(String(id)) : null;
    if (after?.docs?.PRK?.number && after.loadsFrom?.grossKg && (weight !== undefined || grossWeight !== undefined || cargo !== undefined)) {
      const w = require('../KIPIS_skills/PRK/navigateToCargo').draftWeights(after);
      if (w && w.total !== Number(after.loadsFrom.grossKg)) {
        const m = orderStore.markWeightAmend(after.id, w.total);
        if (m.error) amend = { ok: false, detail: m.error };
        else if (m.needsAmend) amend = (await processWeightAmends({ only: after.id, quietMs: OPERATOR_ACTION_QUIET_MS }))[0] || null;
      }
    }
    res.json({ status: updated ? 'ok' : 'not_found', cargo: resolvedCargo, vessel: resolvedVessel, requeued, amend });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// S9: a bulk truck's loaded weight, as the terminal reported it. It becomes the net and gross
// weight (order + today's Excel row, which the PRK filler reads), the truck goes back in line and a
// filing round starts at once — the PRK draft follows without another click (Pateikti stays human).
app.post('/order/loaded-weight', (req, res) => {
  const order = req.body?.id && orderStore.getOrder(String(req.body.id));
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (!order.bulk) return res.status(400).json({ error: 'Only bulk trucks get their weight after loading' });
  if (order.docs?.PRK?.number) return res.status(400).json({ error: `This truck already has PRK ${order.docs.PRK.number}` });
  const kg = Math.round(Number(String(req.body.kg ?? '').replace(/[\s,]/g, '').replace(/t$/i, '')));
  if (!(kg >= 1000 && kg <= 60000)) return res.status(400).json({ error: 'The loaded weight must be in kg, between 1 000 and 60 000' });
  const day = orderStore.dateOf(order.id);   // today's truck, or one for a later day (its own day's file)
  const inExcel = day >= todayString() && updateOrderFields(order.plate, { weight: String(kg), grossWeight: String(kg) }, day);
  if (!inExcel) return res.json({ status: 'error', message: `The weight was not saved: ${order.plate} is not in today's orders file, so its PRK cannot be filed automatically — file it by hand in KIPIS.` });
  orderStore.setLoadedWeight(order.id, kg);
  console.log(`Loaded weight: ${order.plate} ${kg} kg — PRK next`);
  setTimeout(() => autoRound('loaded weight entered', OPERATOR_ACTION_QUIET_MS).catch(err => console.error('Auto round:', err.message)), 500);
  res.json({ status: 'ok', kg });
});

// The legacy POST /run (ran kipisLoad with no session or busy check) was removed 2026-11-11 —
// nothing called it. Filing goes through /run-prk and the queue.

// A restart in the middle of a filing (MML748//SN218, 2026-11-24 10:23: the process was stopped
// while the lot was being chosen) left the truck in "filing" for good — the dashboard showed it as
// working, and nothing picks up a "filing" truck. Nothing is filing when the process starts, so such
// a truck is "not filed" now: with no PRK it is a transient stop and the automatic retry takes it
// (A10 — that round reads KIPIS's PRK list first, so a draft saved just before the stop is adopted,
// not filed twice). One that already has a PRK waits for Pateikti as a draft.
function recoverInterruptedFilings() {
  for (const date of orderStore.workDays()) {
    for (const o of orderStore.listOrders(date)) {
      if (o.state !== 'filing') continue;
      if (o.docs?.PRK?.number) {
        orderStore.setState(o.id, 'drafted', { actor: 'system', date, detail: `the filing was interrupted by a restart; PRK ${o.docs.PRK.number} is on it — waiting for Pateikti` });
      } else {
        orderStore.setState(o.id, 'failed', { actor: 'system', date, detail: 'Filing interrupted by a PortSystem restart — will be tried again automatically' });
        orderStore.markFailure(o.id, 'transient', { date });
      }
      console.log(`Startup: ${o.plate} (${o.id}) was left in "filing" by a restart — ${o.docs?.PRK?.number ? 'drafted' : 'not filed, retried automatically'}`);
    }
  }
}
try { recoverInterruptedFilings(); } catch (err) { console.warn(`Startup: interrupted filings not checked — ${err.message}`); }

const PORT = 3001;
app.listen(PORT, () => {
  console.log(`Port Operations Panel running at http://localhost:${PORT}`);
  const os = require('os');
  for (const iface of Object.values(os.networkInterfaces()).flat()) {
    if (iface.family === 'IPv4' && !iface.internal) {
      console.log(`  also reachable on the LAN at: http://${iface.address}:${PORT}`);
    }
  }
});
