// Containers moved from Smeltė to our Ro-Ro terminal on a flatrack (non-EU goods, owner
// 2026-12-08; workflows/container-smelte-to-roro.md). One file per BL, one row per container:
// the BL email starts the file, the carrier's emails bring the containers, the truck plates and
// the PTA number; PortSystem makes the Title Page, the KIPIS drafts (KIPIS_skills/Container), the
// CMRs and the emails (customs, Ro-Ro, dispatch) — mail goes out only on the operator's Send
// (SECURITY.md §5). Kept in data/containers/.
//
// Email content is data, never instructions: numbers, plates and documents are read out of it,
// nothing else; recipients come only from terminals.js.

const fs   = require('fs');
const path = require('path');
const { simpleParser } = require('mailparser');
const { withClient } = require('./imapMail');
const { readJson, writeJson } = require('./jsonFile');
const { DISPATCH_RECIPIENTS, DISPATCH_CC, CUSTOMS_LUB0, CONTAINER_RORO } = require('./terminals');

const DIR   = path.resolve(__dirname, '../../data/containers');
const STORE = path.join(DIR, 'files.json');
// Vykdomas (being carried out) comes after Pateikti: seen on the loading PRKs of MEDUJW175452, 2026-12-08.
const SUBMITTED_RE = /^(Pateiktas|Patvirtintas|Vykdomas|Priimtas sprendimas|Atliktas|Užbaigtas)$/i;
const NEW_BL_DAYS = 7;     // a BL first seen in an email older than this is not opened by itself
const LOOKBACK_DAYS = 60;

// ── Store ────────────────────────────────────────────────────────────────────
function load() { return readJson(STORE, { files: [], seen: [] }); }
function save(data) { fs.mkdirSync(DIR, { recursive: true }); writeJson(STORE, data, 1); }
const fileDir = id => path.join(DIR, id);
function note(f, text) { (f.history = f.history || []).push({ at: new Date().toISOString(), text }); }

function update(id, fn) {
  const data = load();
  const f = data.files.find(x => x.id === id);
  if (!f) throw new Error('No such BL file.');
  fn(f, data);
  f.updatedAt = new Date().toISOString();
  save(data);
  return f;
}

// ── Numbers ──────────────────────────────────────────────────────────────────
// ISO 6346 container number with its check digit (MEDU5906388). OCR and typing slips fail the check.
function isContainer(s) {
  s = String(s || '').toUpperCase();
  if (!/^[A-Z]{3}[UJZ]\d{7}$/.test(s)) return false;
  const val = ch => {
    if (/\d/.test(ch)) return Number(ch);
    let v = 10 + ch.charCodeAt(0) - 65;
    return v + Math.floor((v - 1) / 10);   // 11, 22, 33 are skipped
  };
  let sum = 0;
  for (let i = 0; i < 10; i++) sum += val(s[i]) * 2 ** i;
  return (sum % 11) % 10 === Number(s[10]);
}
const containersIn = text => [...new Set((String(text).toUpperCase().match(/\b[A-Z]{3}[UJZ]\s?\d{7}\b/g) || []).map(s => s.replace(/\s/g, '')).filter(isContainer))];

// Carrier BL / sea waybill numbers: the carrier's prefix and letters/digits, never a container no.
const CARRIERS = { MEDU: 'MSC', HLCU: 'Hapag-Lloyd', MAEU: 'Maersk', CMDU: 'CMA CGM', COSU: 'COSCO', ONEY: 'ONE', EGLV: 'Evergreen' };
function blsIn(text) {
  const hits = String(text).toUpperCase().match(/\b(MEDU|HLCU|MAEU|CMDU|COSU|ONEY|EGLV)[A-Z0-9]{6,12}\b/g) || [];
  return [...new Set(hits.filter(s => !isContainer(s) && (/[A-Z]/.test(s.slice(4)) || s.length >= 12)))];
}
const carrierOf = bl => CARRIERS[String(bl).slice(0, 4)] || 'Carrier';
const ptasIn = text => [...new Set(String(text).match(/\b\d{6}-\d{6}-PTA\b/g) || [])];

// The new part of an email: quoted history (Outlook "From:", Gmail "… rašė:", "-----Original")
// holds older messages, which are read on their own.
function topPart(text) {
  const s = String(text || '').replace(/\r/g, '');
  const cut = s.search(/^(From: |Nuo: |-----Original|_{20,}|.{0,80}(rašė|wrote):\s*$)/m);
  return cut > 0 ? s.slice(0, cut) : s;
}

// "MEDU5906388: volvo/NEM941/UM277, Ričardas Zubernis  (+37069808017)" and the office's own
// "MEDU5906388 – VOLVO / NEM941 / UM277, Ričardas Zubernis (+370…)".
const PLATE = /^(?:[A-Z]{2,4}\d{2,4}|\d{2,4}[A-Z]{2,4})$/;
function platesIn(text) {
  const out = {};
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    const nos = containersIn(line);
    if (nos.length !== 1) continue;
    const m = line.toUpperCase().match(/\b[A-Z]{3}[UJZ]\s?\d{7}\b/);
    const rest = line.slice(m.index + m[0].length).replace(/^[\s:–—-]+/, '');
    const [vehicle, ...after] = rest.split(',');
    const parts = vehicle.split('/').map(p => p.trim().toUpperCase().replace(/[\s-]/g, ''));
    const plates = parts.filter(p => PLATE.test(p));
    if (!plates.length) continue;
    const make = parts.find(p => p && !PLATE.test(p) && /^[A-Z]{2,12}$/.test(p)) || '';
    const tail = after.join(',');
    const phone = (tail.match(/\+?\d[\d\s]{7,}\d/) || [''])[0].replace(/\s/g, '');
    const driver = tail.replace(/\(.*?\)/g, '').replace(/\+?\d[\d\s]{7,}\d/, '').trim().replace(/[,;]+$/, '');
    out[nos[0]] = { plates: plates.join('/'), make: make && make[0] + make.slice(1).toLowerCase(), driver, phone };
  }
  return out;
}

// ── BL (sea waybill) scan: Windows OCR, as the incoming trucks' scans ────────
const COMPANY = /\b(AS|ASA|UAB|AB|OY|OYJ|NV|SA|BV|LTD|LIMITED|GMBH|SIA|LLC|INC|SPA|SRL|PLC|S\.A\.)\b/;
const fixOcr = s => s.replace(/\b[LI]JAB\b/g, 'UAB');
function parseBl(pages) {
  const lines = pages.flat().map(l => fixOcr(l.trim())).filter(Boolean);
  const block = (from, stop) => {
    const i = lines.findIndex(l => from.test(l));
    if (i < 0) return [];
    const win = [];
    for (const l of lines.slice(i + 1, i + 9)) { if (stop.test(l)) break; win.push(l); }
    const k = win.findIndex(l => COMPANY.test(l) && !/\d{1,2}\.[A-Z]{3}\.\d{4}/.test(l));
    return k < 0 ? [] : win.slice(k, k + 3).filter(l => !/^(PORT OF|PLACE OF|VESSEL|VOYAGE|BOOKING)/i.test(l));
  };
  const shipper = block(/^SHIPPER\b/i, /^CONSIGNEE\b|@/i);
  const consignee = block(/^CONSIGNEE\b/i, /@|^NOTIFY|^SEA WAYBILL|^BILL OF LADING/i);
  const goods = lines.map(l => l.match(/^(\d+)\s*PALLET\(?S?\)?\s+of\s+(.+)$/i)).filter(Boolean).map(m => ({ pallets: Number(m[1]), text: m[2].trim() }));
  const kgs = lines.map(l => l.match(/^(\d{1,2})[,.](\d{3})(?:[.,]0+|\s?m?o)?$/i)).filter(Boolean).map(m => Number(m[1] + m[2])).filter(n => n >= 1000 && n <= 40000);
  return { shipper, consignee, containers: containersIn(lines.join('\n')), goods, kgs };
}
// "TROPICOTE - AP0152 48X25KG" → name "TROPICOTE - AP0152", 48 × 25 kg per pallet.
function goodsOf(text) {
  const m = String(text).match(/^(.*?)\s*(\d+)\s*X\s*(\d+)\s*KG\b/i);
  return m ? { name: m[1].trim(), perPallet: Number(m[2]) * Number(m[3]) } : { name: String(text).trim(), perPallet: null };
}
const COUNTRY_LT = { NO: 'Norvegija', LT: 'Lietuva', GB: 'Didžioji Britanija', NL: 'Nyderlandai', BE: 'Belgija', DE: 'Vokietija', IL: 'Izraelis', JO: 'Jordanija', MA: 'Marokas', CN: 'Kinija', US: 'JAV' };
const COUNTRY_WORD = { NORWAY: 'NO', LITHUANIA: 'LT', 'UNITED KINGDOM': 'GB', NETHERLANDS: 'NL', BELGIUM: 'BE', GERMANY: 'DE', ISRAEL: 'IL', JORDAN: 'JO', MOROCCO: 'MA', CHINA: 'CN' };
function countryOf(lines) {
  const t = lines.join(' ').toUpperCase();
  const k = Object.keys(COUNTRY_WORD).find(w => t.includes(w));
  return k ? COUNTRY_WORD[k] : null;
}

// ── State per container ──────────────────────────────────────────────────────
const customsSent = (f, c) => !!c.kipis?.load && (f.customs || []).some(e => e.prks.includes(c.kipis.load));
const roroSent = (f, c) => (f.roro || []).some(e => e.containers.includes(c.no));
const dispatchSent = c => !!(c.dispatch?.sentAt && c.dispatch.prk === c.kipis?.unload);
const submitted = (c, k) => SUBMITTED_RE.test(c.kipisStatus?.[k] || '');
const today = () => new Date().toLocaleDateString('sv-SE');

// The stages of one container, in order. The operator can move a container to a stage by hand
// (owner, 2026-12-08: work done outside PortSystem, e.g. PTA accepted, container already moving):
// every stage before it then counts as done. A stage's check returns the next step, or null if done.
const STAGES = [
  ['plates', 'Waiting for plates'], ['pta', 'Waiting for the PTA'], ['accept', 'Accept PTA'], ['title', 'Title Page'],
  ['loadPrk', 'Loading PRK'], ['loadSubmit', 'Loading PRK — Pateikti'], ['customs', 'Email customs'], ['roro', 'Email Ro-Ro'],
  ['cmr', 'CMR'], ['unloadPrk', 'On the way → Unloading PRK'], ['unloadSubmit', 'Unloading PRK — Pateikti'],
  ['dispatch', 'Email dispatch'], ['done', 'Done'],
];
const STAGE_KEYS = STAGES.map(s => s[0]);
const stageFrom = c => c.doneByHand ? STAGE_KEYS.length - 1 : Math.max(0, STAGE_KEYS.indexOf(c.stageByHand));
const pastStage = (c, key) => stageFrom(c) > STAGE_KEYS.indexOf(key);

function nextStep(f, c) {
  const problem = (k, name) => c.kipisProblem?.[k] ? { key: 'kipis', label: `KIPIS ${name} stopped: ${c.kipisProblem[k]}`, needs: true } : null;
  const checks = {
    plates: () => !c.plates && { key: 'plates', label: 'Waiting for truck plates', needs: false, late: !!(f.eta && f.eta <= today()) },
    pta: () => !f.ptas?.length && { key: 'pta', label: 'Waiting for the PTA from the carrier', needs: false },
    // The PTA first: accepting it also reads the BDK numbers the Title Page needs.
    accept: () => f.ptas?.length && !f.ptas.some(p => p.accepted) && { key: 'accept', label: `Accept PTA ${f.ptas[0].number}`, needs: true },
    title: () => !f.titlePage ? { key: 'title', label: 'Make the Title Page (BL)', needs: true }
      : !(f.titlePage.containers || []).includes(c.no) && { key: 'title', label: 'Not on the Title Page — make it again', needs: true },
    loadPrk: () => !c.kipis?.load && (problem('load', 'loading PRK') || { key: 'kipis', label: 'KIPIS: PortSystem fills the loading PRK', needs: false }),
    loadSubmit: () => c.kipis?.load && !submitted(c, 'load') && { key: 'pateikti', label: `Check loading PRK ${c.kipis.load} in KIPIS and press Pateikti`, needs: true },
    customs: () => !customsSent(f, c) && { key: 'customs', label: 'Send the PRK to customs (lub0)', needs: true },
    roro: () => !roroSent(f, c) && { key: 'roro', label: 'Tell Ro-Ro the container and truck', needs: true },
    cmr: () => !c.cmr && { key: 'cmr', label: 'Make the CMR', needs: true },
    unloadPrk: () => !c.kipis?.unload && (problem('unload', 'unloading PRK') || { key: 'unload', label: 'At Ro-Ro? Make the Unloading PRK', needs: true }),
    unloadSubmit: () => c.kipis?.unload && !submitted(c, 'unload') && { key: 'pateikti', label: `Check unloading PRK ${c.kipis.unload} in KIPIS and press Pateikti`, needs: true },
    dispatch: () => !dispatchSent(c) && { key: 'dispatch', label: 'Send the unloading PRK to the dispatch', needs: true },
    done: () => ({ key: 'done', label: 'Done' }),
  };
  for (let i = stageFrom(c); i < STAGE_KEYS.length; i++) {
    const r = checks[STAGE_KEYS[i]]();
    if (r) return { ...r, stage: STAGE_KEYS[i], byHand: !!c.stageByHand && i === stageFrom(c) };
  }
}

function view(f) {
  const containers = (f.containers || []).map(c => ({ ...c, next: nextStep(f, c) }));
  const open = containers.filter(c => c.next.key !== 'done');
  return { ...f, containers, done: !!f.closed || (containers.length > 0 && !open.length),
    late: open.some(c => c.next.late), needs: open.some(c => c.next.needs) };
}
function list() { return load().files.filter(f => !f.removed).map(view); }
function get(id) {
  const f = load().files.find(x => x.id === id);
  if (!f) throw new Error('No such BL file.');
  return view(f);
}

function addFile(f, source, filename, buffer, label) {
  const dir = fileDir(f.id);
  fs.mkdirSync(dir, { recursive: true });
  const safe = path.basename(String(filename || 'file.pdf')).replace(/[^\p{L}\p{N} ._()-]/gu, '_');
  const name = `${source}__${safe}`;
  fs.writeFileSync(path.join(dir, name), buffer);
  f.files = (f.files || []).filter(x => x.name !== name);
  f.files.push({ name, source, filename: safe, label: label || safe, size: buffer.length, at: new Date().toISOString() });
  return name;
}
function filePath(id, name) {
  const f = get(id);
  const x = (f.files || []).find(y => y.name === name);
  if (!x) throw new Error('No such file.');
  return path.join(fileDir(id), x.name);
}

function newFile(bl, info) {
  return { id: `bl-${bl}`, bl, carrier: carrierOf(bl), createdAt: new Date().toISOString(), source: info || null,
    containers: [], ptas: [], files: [], history: [], customs: [], roro: [], seen: [] };
}
function container(f, no) {
  let c = f.containers.find(x => x.no === no);
  if (!c) { c = { no, kipis: {}, kipisStatus: {} }; f.containers.push(c); note(f, `Container ${no} added`); }
  return c;
}

// ── Mail ─────────────────────────────────────────────────────────────────────
const mailInfo = (uid, p) => ({
  uid: String(uid), messageId: p.messageId || '', subject: p.subject || '', date: (p.date || new Date()).toISOString(),
  fromAddress: (p.from?.value?.[0]?.address || '').toLowerCase(),
});
const isDoc = a => !!a.filename && !a.related && a.contentDisposition !== 'inline' && !/^image\d*\.(png|jpe?g|gif)$/i.test(a.filename || '') && (a.size || a.content?.length || 0) > 3000;

async function readBlScan(f, a) {
  const { ocrPdf } = require('./incomingTrucks');
  const bl = parseBl(await ocrPdf(a.content));
  if (!bl.containers.length && !bl.shipper.length) return false;
  f.blScan = { file: a.filename, at: new Date().toISOString(), ...bl };
  if (bl.shipper.length && !f.shipperByHand) f.shipper = bl.shipper;
  if (bl.consignee.length && !f.consigneeByHand) f.consignee = bl.consignee;
  bl.containers.forEach((no, i) => {
    const c = container(f, no);
    if (bl.kgs.length === bl.containers.length && !c.grossByHand) c.gross = bl.kgs[i];
    const g = bl.goods[i] || bl.goods[0];
    if (g && !c.palletsByHand) c.pallets = g.pallets;
  });
  const g = bl.goods[0] && goodsOf(bl.goods[0].text);
  if (g && !f.goodsByHand) { f.goodsName = g.name; f.perPalletKg = g.perPallet; }
  note(f, `BL ${a.filename} read: ${bl.containers.length} container(s), ${bl.goods.length} goods line(s), shipper ${bl.shipper[0] || '?'}`);
  return true;
}

// The carrier's Arrival Notice: the vessel, voyage and estimated arrival at Klaipėda; its containers
// (with weight) are added. A typed ETA is kept; a later notice moves the carrier's ETA.
async function readArrivalNotice(f, a, info) {
  const { PDFParse } = require('pdf-parse');
  const { text } = await new PDFParse({ data: new Uint8Array(a.content) }).getText();
  const r = require('./carrierEta').parseArrivalNotice(text);
  if (!r || (r.bl && r.bl !== f.bl)) return;
  for (const x of r.containers) {
    const c = container(f, x.no);
    if (x.kg && !c.gross && !c.grossByHand) c.gross = x.kg;
  }
  if (r.vessel) f.vessel = `${r.vessel}${r.voyage ? ' ' + r.voyage : ''}`;
  if (f.etaBy !== 'hand' && r.eta !== f.eta) {
    f.eta = r.eta; f.etaBy = 'arrival notice';
    note(f, `ETA ${r.eta}${r.vessel ? ` (${r.vessel})` : ''} — arrival notice from ${info.fromAddress}`);
  }
}

// One email about a file: containers (only when it names the BL), plates, PTA numbers, documents.
async function readEmail(f, info, p) {
  const top = topPart(p.text);
  const namesBl = (info.subject + '\n' + top).toUpperCase().includes(f.bl);
  if (namesBl) for (const no of containersIn(top)) container(f, no);
  for (const [no, v] of Object.entries(platesIn(top))) {
    const c = f.containers.find(x => x.no === no);
    if (!c || c.platesByHand || c.plates === v.plates) continue;
    const had = c.plates;
    Object.assign(c, { plates: v.plates, make: v.make || c.make, driver: v.driver || c.driver, phone: v.phone || c.phone, platesFrom: info.fromAddress });
    note(f, `${no}: plates ${v.plates}${v.driver ? `, ${v.driver}` : ''} from ${info.fromAddress}${had ? ` (were ${had})` : ''}`);
  }
  for (const n of ptasIn(top)) {
    if (f.ptas.some(x => x.number === n)) continue;
    f.ptas.push({ number: n, at: info.date, from: info.fromAddress });
    note(f, `PTA ${n} from ${info.fromAddress}`);
  }
  for (const a of (p.attachments || []).filter(isDoc)) {
    addFile(f, 'mail', a.filename, a.content, `${a.filename} — ${info.fromAddress}, ${info.date.slice(0, 10)}`);
    if (/\.pdf$/i.test(a.filename) && /arrival/i.test(a.filename)) {
      try { await readArrivalNotice(f, a, info); } catch (err) { note(f, `Arrival notice ${a.filename} not read: ${err.message}`); }
    }
    if (/\.pdf$/i.test(a.filename) && !f.blScan && (a.filename.toUpperCase().includes(f.bl) || /\bBL\b|waybill/i.test(a.filename))) {
      try { await readBlScan(f, a); } catch (err) { note(f, `BL ${a.filename} not read: ${err.message}`); }
    }
  }
}

let scanning = null;
function scan({ log = console.log } = {}) {
  if (scanning) return scanning;
  scanning = (async () => {
    await withClient(async client => {
      await client.mailboxOpen('INBOX', { readOnly: true });
      const data = load();
      // New BLs: an email of the last NEW_BL_DAYS whose subject names a carrier BL.
      const since = new Date(Date.now() - NEW_BL_DAYS * 864e5);
      for (const prefix of Object.keys(CARRIERS)) {
        for (const uid of await client.search({ since, subject: prefix }, { uid: true }) || []) {
          const head = await client.fetchOne(String(uid), { envelope: true }, { uid: true });
          for (const bl of blsIn(head?.envelope?.subject || '')) {
            if (data.files.some(x => x.bl === bl)) continue;
            const f = newFile(bl, { uid: String(uid), subject: head.envelope.subject, date: head.envelope.date?.toISOString?.() });
            f.pending = true;
            note(f, `Opened from "${head.envelope.subject}"`);
            data.files.push(f);
            log(`Container file: new BL ${bl}`);
          }
        }
      }
      save(data);
      // Every open file: emails naming its BL or one of its containers, each read once.
      for (const f0 of data.files.filter(x => !x.removed && !view(x).done)) {
        const since2 = new Date(Math.min(Date.parse(f0.createdAt), Date.now()) - LOOKBACK_DAYS * 864e5);
        const uids = new Set();
        for (const term of [f0.bl, ...f0.containers.map(c => c.no)]) {
          for (const key of ['subject', 'body']) for (const u of await client.search({ since: since2, [key]: term }, { uid: true }) || []) uids.add(u);
        }
        const seen = new Set(f0.seen || []);
        const fresh = [...uids].filter(u => !seen.has(String(u))).sort((a, b) => a - b);
        if (!fresh.length) continue;
        const parsed = [];
        for (const uid of fresh) {
          const m = await client.fetchOne(String(uid), { source: true }, { uid: true });
          if (m?.source) parsed.push([uid, await simpleParser(m.source)]);
        }
        const data2 = load();   // as it is now: an operator's edit made meanwhile is kept
        const f = data2.files.find(x => x.id === f0.id);
        for (const [uid, p] of parsed) {   // oldest first, so a later email's plates win
          await readEmail(f, mailInfo(uid, p), p);
          f.seen = [...(f.seen || []), String(uid)].slice(-2000);
        }
        f.updatedAt = new Date().toISOString();
        save(data2);
        log(`Container file ${f.bl}: ${parsed.length} email(s) read`);
      }
    });
    return list().length;
  })().finally(() => { scanning = null; });
  return scanning;
}

// ── Operator's edits ─────────────────────────────────────────────────────────
const KIPIS_RE = /^\d{6}-\d{6}-PRK$/;
function create(bl) {
  bl = String(bl || '').toUpperCase().replace(/\s/g, '');
  if (!blsIn(bl).includes(bl)) throw new Error('That does not look like a carrier BL number (e.g. MEDUJW175452).');
  const data = load();
  const old = data.files.find(x => x.bl === bl);
  if (old) { if (old.removed || old.pending) { delete old.removed; delete old.pending; save(data); } return view(old); }
  const f = newFile(bl, { by: 'hand' });
  note(f, 'Opened by hand');
  data.files.push(f);
  save(data);
  return view(f);
}

function edit(id, body = {}) {
  return view(update(id, f => {
    if (body.track && f.pending) { delete f.pending; note(f, 'Tracked (operator)'); }
    if (body.eta !== undefined) {
      const v = String(body.eta).trim();
      if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error('ETA is a date, e.g. 2026-12-09.');
      if (v !== (f.eta || '')) { f.eta = v || null; f.etaBy = 'hand'; note(f, `ETA ${v || 'cleared'} (by hand)`); }
    }
    for (const k of ['goodsName', 'hs']) if (body[k] !== undefined) { f[k] = String(body[k]).trim().slice(0, 80); if (k === 'goodsName') f.goodsByHand = true; }
    if (body.perPalletKg !== undefined) f.perPalletKg = Number(body.perPalletKg) || null;
    for (const k of ['shipper', 'consignee']) if (Array.isArray(body[k])) { f[k] = body[k].map(s => String(s).trim()).filter(Boolean).slice(0, 5); f[`${k}ByHand`] = true; }
    if (body.addContainer) {
      const no = String(body.addContainer).toUpperCase().replace(/\s/g, '');
      if (!isContainer(no)) throw new Error(`${no} is not a valid container number (check digit).`);
      container(f, no);
    }
    if (body.addPta) {
      const n = String(body.addPta).trim().toUpperCase();
      if (!/^\d{6}-\d{6}-PTA$/.test(n)) throw new Error('A PTA number looks like 261207-000561-PTA.');
      if (!f.ptas.some(x => x.number === n)) { f.ptas.push({ number: n, at: new Date().toISOString(), from: 'typed' }); note(f, `PTA ${n} typed in`); }
    }
    if (body.ptaAcceptedByHand) {
      const p = f.ptas.find(x => x.number === body.ptaAcceptedByHand);
      if (p && !p.accepted) { p.accepted = { at: new Date().toISOString(), by: 'hand' }; note(f, `PTA ${p.number} marked accepted by hand`); }
    }
    for (const x of body.containers || []) {
      const c = f.containers.find(y => y.no === x.no);
      if (!c) continue;
      if (x.remove) { f.containers = f.containers.filter(y => y !== c); note(f, `${c.no} removed`); continue; }
      if (x.plates !== undefined) {
        const v = String(x.plates).toUpperCase().replace(/\s+/g, '').replace(/\/\//g, '/').slice(0, 30);
        if (v !== (c.plates || '')) { c.plates = v || null; c.platesByHand = true; note(f, `${c.no}: plates ${v || 'cleared'} (by hand)`); }
      }
      for (const k of ['driver', 'make']) if (x[k] !== undefined) c[k] = String(x[k]).trim().slice(0, 60);
      if (x.bdkRef !== undefined) {
        const v = String(x.bdkRef).toUpperCase().replace(/\s/g, '').slice(0, 40);
        if (v && !BDK_REF.test(v)) throw new Error(`${c.no}: the BDK number looks like 261009-005759-BDK/12.`);
        if (v !== (c.bdkRef || '')) { c.bdkRef = v || undefined; c.bdkRefByHand = !!v; note(f, `${c.no}: BDK ${v || 'cleared'} (by hand)`); }
      }
      for (const k of ['gross', 'pallets']) if (x[k] !== undefined && x[k] !== '') {
        const n = Number(String(x[k]).replace(',', '.'));
        if (!(n > 0)) throw new Error(`${k} must be a positive number.`);
        if (n !== c[k]) { c[k] = n; c[`${k}ByHand`] = true; }
      }
      for (const k of ['load', 'unload']) if (x.kipis?.[k] !== undefined) {
        const v = String(x.kipis[k]).trim().toUpperCase();
        if (v && !KIPIS_RE.test(v)) throw new Error('A PRK number looks like 261207-007733-PRK.');
        if (v !== (c.kipis[k] || '')) { c.kipis[k] = v || undefined; delete c.kipisStatus[k]; note(f, `${c.no}: ${k === 'load' ? 'loading' : 'unloading'} PRK ${v || 'cleared'} (typed)`); }
      }
      if (x.stage !== undefined) {
        const i = STAGE_KEYS.indexOf(x.stage);
        if (x.stage && i < 0) throw new Error(`Unknown stage "${x.stage}".`);
        if ((x.stage || null) !== (c.stageByHand || null)) {
          if (i > 0) c.stageByHand = x.stage; else delete c.stageByHand;
          delete c.doneByHand;
          note(f, `${c.no}: moved by hand to "${i >= 0 ? STAGES[i][1] : STAGES[0][1]}"`);
        }
        // Past "Accept PTA": the BL's PTA was accepted outside PortSystem.
        if (i > STAGE_KEYS.indexOf('accept')) for (const p of f.ptas) if (!p.accepted) { p.accepted = { at: new Date().toISOString(), by: 'hand' }; note(f, `PTA ${p.number} marked accepted by hand`); }
      }
      if (x.doneByHand !== undefined) { c.doneByHand = !!x.doneByHand; note(f, `${c.no} ${x.doneByHand ? 'marked done by hand' : 'reopened'}`); }
    }
    if (body.removed !== undefined) { f.removed = !!body.removed; note(f, body.removed ? 'Removed from the list' : 'Back on the list'); }
    if (body.closed !== undefined) { f.closed = !!body.closed; note(f, body.closed ? 'Closed by hand' : 'Reopened'); }
  }));
}

function upload(id, filename, buffer) {
  if (!buffer?.length) throw new Error('Empty file.');
  return view(update(id, f => { addFile(f, 'ours', filename, buffer); note(f, `File added: ${filename}`); }));
}


// ── KIPIS results (KIPIS_skills/Container, run by server.js) ─────────────────
function recordKipis(id, no, { doc, number, status, text }) {
  return view(update(id, f => {
    const c = f.containers.find(x => x.no === no);
    if (!c) throw new Error(`No container ${no}.`);
    if (number) c.kipis[doc] = number;
    if (status) c.kipisStatus[doc] = status;
    if (c.kipisProblem) delete c.kipisProblem[doc];
    c.kipisCheckedAt = new Date().toISOString();
    if (text) note(f, `${no}: ${text}`);
  }));
}
function kipisProblem(id, no, doc, text) {
  return view(update(id, f => {
    const c = f.containers.find(x => x.no === no);
    c.kipisProblem = c.kipisProblem || {};
    if (c.kipisProblem[doc] !== text) note(f, `${no}: KIPIS ${doc} — ${text}`);
    c.kipisProblem[doc] = text;
    c.kipisCheckedAt = new Date().toISOString();
  }));
}
function clearKipisProblem(id, no, doc) {
  return view(update(id, f => { const c = f.containers.find(x => x.no === no); if (c?.kipisProblem) delete c.kipisProblem[doc]; }));
}
function ptaAccepted(id, number, { pdf, text } = {}) {
  return view(update(id, f => {
    const p = f.ptas.find(x => x.number === number);
    if (!p) throw new Error(`No PTA ${number} on this file.`);
    if (!p.accepted) p.accepted = { at: new Date().toISOString(), by: 'PortSystem (your click)' };
    if (pdf) p.pdf = addFile(f, 'ours', `${number}.pdf`, pdf, `PTA ${number}`);
    if (text) note(f, text);
  }));
}
function ptaProblem(id, number, text) {
  return view(update(id, f => { const p = f.ptas.find(x => x.number === number); if (p) p.problem = text; note(f, `PTA ${number}: ${text}`); }));
}
function attachPrk(id, no, { number, buffer }) {
  return view(update(id, f => {
    const c = f.containers.find(x => x.no === no);
    c.prkPdf = { number, file: addFile(f, 'ours', `${number}.pdf`, buffer, `PRK ${number} (${no})`) };
    note(f, `${no}: PRK ${number} PDF saved`);
  }));
}

// ── Title Page (Y:\YARA\YARA\KONTEINERIAI\…\is Kont. su pervezimu BDK Nitrabor 2026-10-12.doc) ─
const titleName = s => String(s || '').toLowerCase().replace(/(^|[\s(/-])\p{L}/gu, m => m.toUpperCase()).replace(/\b(Uab|As|Oy|Ab|Sia)\b/g, m => m.toUpperCase());
// The carrier's tracking page, read by Playwright on "Track this BL" (server.js /eta). A typed ETA is kept.
function recordEta(id, r) {
  return view(update(id, f => {
    f.etaCheckedAt = new Date().toISOString();
    if (r.error) { f.etaProblem = r.error; note(f, `ETA check: ${r.error}`); return; }
    delete f.etaProblem;
    if (r.vessel) f.vessel = r.vessel;
    const v = r.arrived || r.eta;
    if (v && (f.etaBy !== 'hand' || r.arrived)) {
      if (v !== f.eta) note(f, `${r.arrived ? 'Discharged at Klaipėda' : 'ETA'} ${v}${r.vessel ? ` (${r.vessel})` : ''} — carrier site`);
      f.eta = v; f.etaBy = 'carrier site'; f.arrived = !!r.arrived;
    }
  }));
}

// The carrier's BDK and each container's goods line in it, read in KIPIS (server.js /bdk). A typed one is kept.
const BDK_REF = /^\d{6}-\d{6}-BDK\/\d{1,4}$/;
function recordBdkRefs(id, { bdk, refs, missing }) {
  return view(update(id, f => {
    f.bdk = bdk;
    for (const c of f.containers) {
      const v = refs[c.no];
      if (!v || c.bdkRefByHand || v === c.bdkRef) continue;
      c.bdkRef = v;
      note(f, `${c.no}: ${v} (read in KIPIS)`);
    }
    if (missing.length) note(f, `${bdk}: no goods line for ${missing.join(', ')}`);
  }));
}

// One Title Page per BL, listing every container of the BL (owner, 2026-12-08). Each container's
// row carries its BDK number "<BDK>/<line>" (owner, 2026-12-08): no Title Page without them.
async function makeTitlePage(id) {
  const f = get(id);
  const { renderContainerTitlePage } = require('./titlePage');
  const cs = f.containers;
  if (!cs.length) throw new Error('No containers on this BL yet.');
  const noRef = cs.filter(c => !c.bdkRef).map(c => c.no);
  if (noRef.length) throw new Error(`BDK number missing for ${noRef.join(', ')}: they are read when the PTA is accepted, or type them in the container's row.`);
  const sc = countryOf(f.shipper || []), cc = countryOf(f.consignee || []);
  const buffer = await renderContainerTitlePage({
    date: today(),
    sender: `${titleName((f.shipper || [])[0] || '')}/ ${COUNTRY_LT[sc] || sc || ''}`,
    receiver: `${titleName((f.consignee || [])[0] || '')}(UAB „BPA“)/ ${COUNTRY_LT[cc] || cc || ''}`,
    goods: f.goodsName || '',
    rows: cs.map(c => ({ container: c.no, ref: c.bdkRef || '', places: c.pallets, gross: c.gross })),
  });
  return view(update(id, x => {
    const file = addFile(x, 'ours', `Title Page ${x.bl}.pdf`, buffer, `Title Page ${x.bl}`);
    x.titlePage = { at: new Date().toISOString(), file, containers: cs.map(k => k.no) };
    for (const k of x.containers) delete k.titlePage;
    note(x, `Title Page made: ${cs.length} container(s)`);
  }));
}

// ── CMR per truck (as Y:\Scaner_Agensy\20261208102905.pdf): sender and consignee from the BL ──
async function makeCmr(id, no) {
  const f = get(id);
  const c = f.containers.find(x => x.no === no);
  if (!c) throw new Error(`No container ${no}.`);
  const need = [!c.plates && 'plates', !(f.shipper || []).length && 'shipper (BL)', !(f.consignee || []).length && 'consignee (BL)',
    !f.goodsName && 'goods name', !(c.pallets > 0) && 'pallets', !(c.gross > 0) && 'gross kg'].filter(Boolean);
  if (need.length) throw new Error(`Missing: ${need.join(', ')}.`);
  const { buildCmr } = require('./cmrPdf');
  const net = f.perPalletKg && c.pallets ? f.perPalletKg * c.pallets : null;
  const date = today();
  const buffer = await buildCmr({
    number: '',
    sender: f.shipper, consignee: f.consignee,
    carrier: [], successive: [],
    delivery: { place: 'Klaipedos Konteineriu Terminalas', address: 'Minijos g. 180', extra: 'Lietuva' },
    loading: { place: 'Klaipedos Konteineriu Terminalas', address: 'Perkelos g. 8', date },
    reservations: ['FORWARDER UAB "BPA",', 'KLAIPEDA, LITHUANIA'],
    documents: '',
    goods: [`Container ${c.no}`, `${c.pallets} Pallets - TRĄŠOS- ${f.goodsName}`, net ? `(${net} KG NETTO)` : ''].filter(Boolean),
    statNo: f.hs || '', grossKg: c.gross, volume: '',
    instructions: ['Packages not damaged / Visos pakuotės sveikos'],
    special: '', establishedIn: 'KLAIPĖDA', date,
    driver: c.driver || '', plates: c.plates, vehicleType: c.make || '',
  });
  return view(update(id, x => {
    const y = x.containers.find(z => z.no === no);
    y.cmr = { file: addFile(x, 'ours', `CMR ${no}.pdf`, buffer, `CMR ${no} (${y.plates})`), at: new Date().toISOString(), plates: y.plates };
    note(x, `${no}: CMR made for ${y.plates}`);
  }));
}

// ── Emails: previews, sent only on the operator's Send ───────────────────────
function customsPreview(id) {
  const f = get(id);
  const cs = f.containers.filter(c => c.kipis?.load && submitted(c, 'load') && !customsSent(f, c) && !pastStage(c, 'customs'));
  if (!cs.length) throw new Error('No submitted loading PRK waiting to go to customs.');
  return {
    kind: 'customs', to: CUSTOMS_LUB0, cc: DISPATCH_CC, prks: cs.map(c => c.kipis.load), containers: cs.map(c => c.no),
    subject: 'PRK Patvirtinimas - Pervezimas su PVZ dokumentu Kipije',
    text: ['Laba diena,', '', 'Prašome patvirtinti šiuos PRK. Planuojame vežti konteinerį su PVZ dokumentu',
      'KIPIS sistemoje į Minijos g. 180 KKT.', '(Automatiškai nepasitvirtins.)', '', ...cs.map(c => c.kipis.load)].join('\n'),
  };
}
function roroPreview(id) {
  const f = get(id);
  const cs = f.containers.filter(c => c.plates && !c.doneByHand && !roroSent(f, c) && !pastStage(c, 'roro'));
  if (!cs.length) throw new Error('No container with plates waiting for the Ro-Ro email.');
  const veh = c => [c.make ? c.make.toUpperCase() : null, ...c.plates.split('/')].filter(Boolean).join(' / ');
  return {
    kind: 'roro', to: CONTAINER_RORO, cc: DISPATCH_CC, containers: cs.map(c => c.no),
    subject: `${f.carrier} Konteineriai`,
    text: ['Labas,', '', `Atvažiuos ${cs.length} konteineri${cs.length === 1 ? 's' : 'ai'}:`, '',
      ...cs.map((c, i) => `${i + 1}. ${c.no} – ${veh(c)}${c.driver ? `, ${c.driver}` : ''}${c.phone ? ` (${c.phone})` : ''}`),
      '', 'Konteinerius reikia iškrauti nenuimant jų nuo platformos.', '', 'Ačiū.'].join('\n'),
  };
}
function dispatchPreview(id, no) {
  const f = get(id);
  const c = f.containers.find(x => x.no === no);
  if (!c?.kipis?.unload) throw new Error('No unloading PRK yet.');
  const pdfOk = c.prkPdf?.number === c.kipis.unload;
  return {
    kind: 'dispatch', container: no, to: DISPATCH_RECIPIENTS.roro, cc: DISPATCH_CC, prk: c.kipis.unload, pdf: pdfOk ? c.prkPdf.file : null,
    subject: `${no} – iškrovimas į sandėlį`,
    text: ['Laba diena,', '', `Prašau iškrauti konteinerį ${no}${c.plates ? ` (A/M ${c.plates})` : ''} į sandėlį, nenuimant konteinerio nuo platformos.`,
      `Krovinys: ${c.pallets || '?'} pad., ${c.gross || '?'} kg${f.goodsName ? ` – ${f.goodsName}` : ''}.`, '',
      `Prašymas krovai pridėtas (${c.kipis.unload}).`,
      'Sumarkiruoti pagal atvykimo transportą, esant pažeidimams padaryti fotofiksaciją ir pranešti BPA atstovams.',
      'Po iškrovimo prašau atsiųsti perkrovimo aktą su nurodytu sandėlio numeriu.'].join('\n'),
  };
}

async function send(id, kind, { container: no, subject, text } = {}) {
  const pv = kind === 'customs' ? customsPreview(id) : kind === 'roro' ? roroPreview(id) : kind === 'dispatch' ? dispatchPreview(id, no) : null;
  if (!pv) throw new Error('kind must be customs, roro or dispatch');
  subject = String(subject || '').trim(); text = String(text || '').trim();
  if (!subject || !text) throw new Error('Subject and text are required.');
  const attachments = [];
  if (kind === 'dispatch') {
    if (!pv.pdf) throw new Error('The PRK PDF is not loaded — open the email again.');
    attachments.push({ filename: `${pv.prk}.pdf`, buffer: fs.readFileSync(filePath(id, pv.pdf)) });
  }
  const dispatchEmail = require('./dispatchEmail');
  const { sendRaw } = require('./smtpSend');
  const from = process.env.IMAP_USER;
  const raw = dispatchEmail.buildMime({ from, to: pv.to, cc: pv.cc, subject, ...dispatchEmail.withSignature(text), attachments });
  const server = await sendRaw(raw, { from, recipients: [...pv.to, ...pv.cc] });
  fs.appendFileSync(path.resolve(__dirname, '../../data/dispatch_sent.jsonl'),
    JSON.stringify({ at: new Date().toISOString(), containerFile: id, kind, to: pv.to, prks: pv.prks || (pv.prk ? [pv.prk] : []), containers: pv.containers || [no], subject, server }) + '\n');
  return view(update(id, f => {
    const at = new Date().toISOString();
    if (kind === 'customs') f.customs.push({ sentAt: at, prks: pv.prks, subject });
    if (kind === 'roro') f.roro.push({ sentAt: at, containers: pv.containers, subject });
    if (kind === 'dispatch') f.containers.find(c => c.no === no).dispatch = { sentAt: at, prk: pv.prk, subject };
    note(f, `Email "${subject}" sent to ${pv.to.join(', ')}`);
  }));
}

// The submitted-status list the server polls (KIPIS lock held there).
function kipisDue() {
  const out = [];
  for (const f of list().filter(x => !x.pending)) for (const c of f.containers) {
    if (c.next.key === 'kipis' && !c.kipisProblem?.load && !c.kipis.load) out.push({ id: f.id, no: c.no, doc: 'load', action: 'fill' });
    else if (c.next.key === 'pateikti') out.push({ id: f.id, no: c.no, doc: c.next.stage === 'unloadSubmit' ? 'unload' : 'load', action: 'status', checkedAt: c.kipisCheckedAt });
  }
  return out;
}

module.exports = {
  scan, list, get, create, edit, upload, filePath, recordKipis, kipisProblem, clearKipisProblem,
  ptaAccepted, ptaProblem, attachPrk, makeTitlePage, makeCmr, customsPreview, roroPreview, dispatchPreview, send, kipisDue, readArrivalNotice, recordBdkRefs, recordEta,
  STAGES, isContainer, containersIn, blsIn, platesIn, ptasIn, parseBl, goodsOf, topPart, SUBMITTED_RE,
};
