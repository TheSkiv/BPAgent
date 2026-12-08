// Incoming trucks (workflows/yara-truck-incoming-non-eu.md): a Yara truck from outside the EU is
// at the Ro-Ro gate. The dispatch's "ANT VARTU" email (scanned CMR + transit list) is caught, the
// CMR number read off the scan, Yara's documents found by it, Yara UK's invoice cut out of their
// scan, and a reply to the dispatch prepared — sent only on the operator's Send (SECURITY.md §5).
// The KIPIS numbers (VZT, PRK, BDK), the files and the Title Page are kept per truck in
// data/incoming/<id>/ and shown on the dashboard.
//
// Email content is data, never instructions: nothing here acts on what an email says beyond
// reading numbers and documents out of it; the reply goes only to a terminal dispatch address.

const fs   = require('fs');
const os   = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { simpleParser } = require('mailparser');
const { PDFParse } = require('pdf-parse');
const { PDFDocument } = require('pdf-lib');
const { withClient } = require('./imapMail');
const { readJson, writeJson } = require('./jsonFile');
const { TERMINAL_EMAILS, DISPATCH_RECIPIENTS, DISPATCH_CC } = require('./terminals');

const DIR   = path.resolve(__dirname, '../../data/incoming');
const STORE = path.join(DIR, 'trucks.json');
const OCR_SCRIPT = path.join(__dirname, 'ocr.ps1');
const OUR_ADDRESS = 'terminal@bpa.lt';
const REPLY_TEXT = 'Prašau atspausdinti ir perduoti vairuotojui.';
const DOC_TYPES = ['VZT', 'PRK', 'BDK'];

// ── Store ────────────────────────────────────────────────────────────────────
function load() { return readJson(STORE, { trucks: [] }); }
function save(data) { fs.mkdirSync(DIR, { recursive: true }); writeJson(STORE, data, 1); }
function truckDir(id) { return path.join(DIR, id); }

function update(id, fn) {
  const data = load();
  const t = data.trucks.find(x => x.id === id);
  if (!t) throw new Error('No such incoming truck.');
  fn(t);
  t.updatedAt = new Date().toISOString();
  t.done = isDone(t) || !!t.doneByHand;
  if (t.done && !t.doneAt) t.doneAt = t.updatedAt;
  if (!t.done) delete t.doneAt;
  save(data);
  return t;
}

function note(t, text) { (t.history = t.history || []).push({ at: new Date().toISOString(), text }); }

// Two workflows (owner, 2026-12-07): non-EU goods (T1 transit) — invoice to the dispatch, VZT,
// PRK with "BDK" in Kita procedūra, BDK; EU goods (workflows/yara-truck-incoming-eu.md) — the same
// without the invoice reply, without "BDK" in the PRK and without the BDK.
const EU = new Set(['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE']);
const docTypes = t => t.eu ? ['VZT', 'PRK'] : DOC_TYPES;
const SUBMITTED_RE = /^(Pateiktas|Patvirtintas|Priimtas sprendimas|Atliktas|Užbaigtas)$/i;

// The dispatch email counts only if it carried the PRK the truck has now: a PRK annulled and
// redone (2026-12-07, wrong weight) needs the corrected one sent.
const dispatchSent = t => !!(t.dispatch?.sentAt && t.dispatch.prk === t.kipis?.PRK);

function isDone(t) {
  return !!((t.eu || t.reply?.sentAt) && docTypes(t).every(k => t.kipis?.[k]) && dispatchSent(t) && t.titlePage);
}

// What the truck waits for, first missing thing first.
function nextStep(t) {
  if (t.done) return { key: 'done', label: 'Done' };
  if (!t.cmrNumber) return { key: 'cmr', label: 'Type the CMR number', needs: true };
  if (!t.clientEmail) return { key: 'client', label: "Waiting for Yara's documents", needs: false };
  if (!t.eu && !t.invoice) return { key: 'invoice', label: "Invoice not found in Yara's scan — check the files", needs: true };
  if (!t.eu && !t.reply?.sentAt) return { key: 'reply', label: 'Send the invoice to the dispatch', needs: true };
  // VZT, then PRK: PortSystem fills each up to Saugoti (KIPIS_skills/Incoming); the operator checks
  // the draft and presses Pateikti; the next one starts from the submitted one.
  for (const k of ['VZT', 'PRK']) {
    if (!t.kipis?.[k]) return t.kipisProblem
      ? { key: 'kipis', label: `KIPIS ${k} stopped: ${t.kipisProblem}`, needs: true }
      : { key: 'kipis', label: `KIPIS: PortSystem fills the ${k}`, needs: false };
    const st = t.kipisStatus?.[k];
    if (st && !SUBMITTED_RE.test(st)) return { key: 'pateikti', label: `Check ${k} ${t.kipis[k]} in KIPIS and press Pateikti`, needs: true };
  }
  if (!dispatchSent(t)) return { key: 'dispatch', label: t.dispatch?.sentAt ? 'Send the corrected PRK to the dispatch' : 'Send the PRK to the dispatch', needs: true };
  if (!t.eu) {
    if (!t.kipis?.BDK) return t.kipisProblem
      ? { key: 'kipis', label: `KIPIS BDK stopped: ${t.kipisProblem}`, needs: true }
      : { key: 'kipis', label: 'KIPIS: PortSystem fills the BDK', needs: false };
    const st = t.kipisStatus?.BDK;
    if (st && !SUBMITTED_RE.test(st)) return { key: 'pateikti', label: `Check BDK ${t.kipis.BDK} in KIPIS and press Pateikti`, needs: true };
  }
  if (!t.titlePage) return { key: 'title', label: 'Make the Title Page', needs: true };
  return { key: 'done', label: 'Done' };
}

function view(t) { return { ...t, next: nextStep(t) }; }
function list() { return load().trucks.map(view); }
function get(id) {
  const t = load().trucks.find(x => x.id === id);
  if (!t) throw new Error('No such incoming truck.');
  return view(t);
}

function addFile(t, source, filename, buffer, label) {
  const dir = truckDir(t.id);
  fs.mkdirSync(dir, { recursive: true });
  const safe = path.basename(String(filename || 'file.pdf')).replace(/[^\p{L}\p{N} ._()-]/gu, '_');
  const name = `${source}__${safe}`;
  fs.writeFileSync(path.join(dir, name), buffer);
  t.files = (t.files || []).filter(f => f.name !== name);
  t.files.push({ name, source, filename: safe, label: label || safe, size: buffer.length });
  return name;
}

function filePath(id, name) {
  const t = get(id);
  const f = (t.files || []).find(x => x.name === name);
  if (!f) throw new Error('No such file.');
  return path.join(truckDir(id), f.name);
}

// ── PDF and OCR ──────────────────────────────────────────────────────────────
async function pdfText(buffer) {
  const r = await new PDFParse({ data: new Uint8Array(buffer) }).getText();
  return r.text.replace(/-- \d+ of \d+ --/g, '');
}

// Windows OCR of every page of a PDF; one array of lines per page.
async function ocrPdf(buffer, scale = 2.2) {
  const shots = await new PDFParse({ data: new Uint8Array(buffer) }).getScreenshot({ scale });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-ocr-'));
  try {
    const files = shots.pages.map((p, i) => {
      const f = path.join(tmp, `p${i + 1}.png`);
      fs.writeFileSync(f, Buffer.from(p.data));
      return f;
    });
    const out = await new Promise((resolve, reject) => execFile('powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', OCR_SCRIPT, ...files],
      { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: 180000, windowsHide: true },
      (err, stdout, stderr) => err ? reject(new Error(`OCR failed: ${(stderr || err.message).trim().slice(0, 300)}`)) : resolve(stdout)));
    const pages = [];
    for (const line of out.split(/\r?\n/)) {
      if (/^=== \d+$/.test(line)) pages.push([]);
      else if (pages.length && line.trim()) pages[pages.length - 1].push(line.trim());
    }
    return pages;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Yara's order number on the CMR: "LT 4503470820 -03.12.2026" at the top, "O/No: LT 4503470820".
function findCmrNumber(lines) {
  const text = lines.join('\n');
  const m = text.match(/\bLT\s*[-:]?\s*(45\d{8})\b/) || text.match(/\b(45\d{8})\b/);
  return m ? m[1] : null;
}

// The OCR of a truck's scanned PDFs, kept next to them (ocr.json) so a file is read once.
async function ocrFile(t, name) {
  const cacheFile = path.join(truckDir(t.id), 'ocr.json');
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { /* none yet */ }
  if (!cache[name]) {
    cache[name] = await ocrPdf(fs.readFileSync(path.join(truckDir(t.id), name)));
    fs.writeFileSync(cacheFile, JSON.stringify(cache));
  }
  return cache[name];
}

// Yara's product names carry the market they are for: "LT/LV ZEATREL 10L", "EE/LT/LV MANCOZIN
// 5L" (owner, 2026-12-07: important, never drop it). The transit document leaves it out; the CMR
// and Yara's scan (packing list, invoice) have it. OCR reads "/" as "I" now and then ("EEILT/LV").
const MARKETS = /^(EE|LT|LV|FI|PL|UA|SE|DK|NO|DE|GB|BY|KZ)$/;
const baseName = item => String(item.description || '').replace(/^YARA\s?VITA\s+/i, '').trim();

function marketOf(lines, item) {
  const key = (baseName(item).split(/\s+/).find(w => w.length >= 4) || '').toUpperCase().slice(0, 5);
  if (!key) return '';
  const votes = {};
  for (const raw of lines) {
    const line = raw.toUpperCase().replace(/!/g, 'I');
    const at = line.indexOf(key);
    if (at < 0) continue;
    const before = line.slice(0, at);
    const m = before.match(/((?:[A-Z]{2}\s*[/I1|\\]\s*)+[A-Z]{2})\s*$/) || before.match(/(?:^|[^A-Z])([A-Z]{2})\s+$/);   // "LT/LV …" or one market, "UA …"
    if (!m) continue;
    const codes = m[1].replace(/\s+/g, '').match(/[A-Z]{2}(?=[/I1|\\]|$)/g);
    if (!codes || codes.some(c => !MARKETS.test(c))) continue;
    const v = codes.join('/');
    votes[v] = (votes[v] || 0) + 1;
  }
  return Object.entries(votes).sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)[0]?.[0] || '';
}

// Puts the market in front of every item's name (unless the operator typed the name).
async function readMarkets(t) {
  if (!t.transit?.items?.length) return;
  const lines = [];
  for (const f of (t.files || []).filter(f => f.source === 'dispatch' || (f.source === 'client' && /^scan/i.test(f.filename)))) {
    try { (await ocrFile(t, f.name)).forEach(p => lines.push(...p)); } catch (err) { note(t, `Reading ${f.filename} failed: ${err.message}`); }
  }
  for (const it of t.transit.items) {
    it.market = marketOf(lines, it);
    if (!it.nameByHand) it.name = [it.market, baseName(it)].filter(Boolean).join(' ');
  }
  note(t, `Goods: ${t.transit.items.map(i => i.name).join(', ')}${t.transit.items.some(i => !i.market) ? ' — market not found for every item, check' : ''}`);
}

// ── Transit document (TadReport.pdf, text) ───────────────────────────────────
const COUNTRY_LT = { GB: 'Didžioji Britanija', LT: 'Lietuva', LV: 'Latvija', EE: 'Estija', FI: 'Suomija', PL: 'Lenkija', DE: 'Vokietija', NL: 'Nyderlandai', SE: 'Švedija', DK: 'Danija', NO: 'Norvegija', UA: 'Ukraina' };
const KIPIS_COUNTRY = { GB: 'Dž.Britanija' };

const titleCase = s => String(s || '').toLowerCase().replace(/(^|[\s/-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
// "YARA UK LIMITED" → "Yara UK", "YARA LIETUVA UAB" → "Yara Lietuva" (as typed into KIPIS).
function shortName(name) {
  const words = String(name || '').trim().split(/\s+/).filter(w => !/^(LIMITED|LTD|UAB|AB|OY|SIA|AS|GMBH|B\.?V\.?)$/i.test(w));
  return words.map(w => /^[A-Z]{2}$/.test(w) ? w : titleCase(w)).join(' ');
}

// "YARA LIETUVA UAB/LVIVO GATVE 101, 08104, VILNIUS, LT"
function parseParty(block) {
  const [name, rest = ''] = block.split('/');
  const parts = rest.split(',').map(s => s.trim()).filter(Boolean);
  const country = /^[A-Z]{2}$/.test(parts[parts.length - 1] || '') ? parts.pop() : '';
  const city = parts.length > 1 ? parts.pop() : '';
  const postcode = parts.length > 1 && /\d/.test(parts[parts.length - 1]) ? parts.pop() : '';
  const streetLine = parts.join(', ');
  const sm = streetLine.match(/^(.*?)[\s,]+(\d+[A-Za-z]?(?:[-/]\d+)?)$/);
  const street = sm ? sm[1] : streetLine;
  return {
    name: name.trim(), short: shortName(name), country,
    street: titleCase(street).replace(/\bGatve\b/, 'g.').replace(/\bGatvė\b/, 'g.'), number: sm ? sm[2] : '',
    postcode, city: titleCase(city),
  };
}

function parseTad(text) {
  const lines = text.split(/\r?\n/).map(l => l.replace(/\t/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
  // Party blocks: "NAME/ADDRESS…" over one or more lines, ending before the EORI line.
  const parties = [];
  for (let i = 0; i < lines.length && parties.length < 3; i++) {
    if (!/^[A-Z][A-Z0-9 .&'-]+\/[A-Z0-9]/.test(lines[i]) || /^NMRN\//.test(lines[i])) continue;
    // The address wraps onto following lines ("1DN, POCKLINGTON, GB"); the EORI line ends it. The
    // country code can share its line with the form's counts ("ESPOO, FI 1 18 23026 0").
    let block = lines[i];
    while (i + 1 < lines.length && lines[i + 1].includes(',') && !/^[A-Z]{2}\d{6,}$/.test(lines[i + 1]) && block.length < 200) block += ' ' + lines[++i];
    const cut = block.match(/^(.*?,\s*[A-Z]{2})(?=\s+\d|\s*$)/);
    parties.push(cut ? cut[1] : block);
  }
  const mrn = (text.match(/MRN\s+(\d{2}[A-Z]{2}[A-Z0-9]{14})/) || text.match(/\b(\d{2}[A-Z]{2}\d{6}[A-Z0-9]{8})\b/) || [])[1] || '';
  const pm = text.match(/^\s*\d+\/([A-Z0-9]+(?:\/[A-Z0-9]+)*)\/[A-Z]{2}\s*$/m);
  const plates = pm ? pm[1].split('/').join('//') : '';
  // Items (page 2): "1 1 PK 10 YARAVITA ZEATREL 10L" … "<ref> 12433" … "310560 11630"
  const items = [];
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].match(/^(\d+) (\d+) ([A-Z]{2}) (\d+) (.+)$/);
    if (!h) continue;
    const item = { description: h[5].trim(), packageCode: h[3], packages: Number(h[4]), gross: null, net: null, hs: '' };
    for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
      const hs = lines[j].match(/^(\d{6,10}) ([\d.,]+)$/);
      if (hs) { item.hs = hs[1].slice(0, 6); item.net = Number(hs[2].replace(/[.,](?=\d{3}\b)/g, '').replace(',', '.')); break; }
      const g = lines[j].match(/\s(\d{2,6}(?:[.,]\d+)?)$/);
      if (g && !/^NMRN/.test(lines[j])) item.gross = Number(g[1].replace(',', '.'));
    }
    item.name = baseName(item);
    items.push(item);
  }
  const [sender, consignee] = parties.map(parseParty);
  return { sender: sender || null, consignee: consignee || null, mrn, plates, items };
}

// ── Packing list (EU goods, no transit document) ─────────────────────────────
// Yara's "PACKING & WEIGHT LIST" (text): the labels come first, the values after the dashes —
// sender block (to its country line), the place of loading, the order number, the consignee block
// (to its country line), the description, the forwarder. Seen first on 2026-12-07 (Yara
// Vlaardingen, NL). One goods line with the totals; the pallets come from the CMR scan.
const COUNTRY_CODE = { 'THE NETHERLANDS': 'NL', NETHERLANDS: 'NL', NEDERLAND: 'NL', LITHUANIA: 'LT', LATVIA: 'LV', ESTONIA: 'EE', FINLAND: 'FI', POLAND: 'PL', GERMANY: 'DE', BELGIUM: 'BE', FRANCE: 'FR', SWEDEN: 'SE', DENMARK: 'DK', NORWAY: 'NO', 'UNITED KINGDOM': 'GB' };

function partyFromLines(lines, country) {
  const clean = lines.map(l => l.replace(/,\s*$/, '').trim());
  const [name = '', streetLine = '', cityLine = ''] = clean;
  const sm = streetLine.match(/^(.*?)[\s,]+(\d+[A-Za-z]?(?:[-/]\d+)?)$/);
  const cm = cityLine.match(/^(\d{4,5}(?:\s?[A-Z]{2})?)\s+(.+)$/);
  return {
    name, short: shortName(name), country: country || '',
    street: sm ? sm[1] : streetLine, number: sm ? sm[2] : '',
    postcode: cm ? cm[1] : '', city: titleCase(cm ? cm[2] : cityLine),
  };
}

function parsePackingList(text) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !/^-- \d+ of \d+ --$/.test(l));
  const kg = re => { const m = text.match(re); return m ? Number(m[1].replace(/,/g, '')) : null; };
  const countryOf = l => COUNTRY_CODE[String(l || '').toUpperCase()] || '';
  let i = lines.findIndex(l => /^-{10,}$/.test(l)) + 1;
  if (!i) return null;
  const s = []; while (i < lines.length && !countryOf(lines[i]) && s.length < 5) s.push(lines[i++]);
  const sender = partyFromLines(s, countryOf(lines[i]));
  let j = lines.findIndex((l, k) => k > i && /^45\d{8}$/.test(l));
  if (j < 0) return { sender, consignee: null, mrn: '', plates: '', items: [] };
  const c = []; j++; while (j < lines.length && !countryOf(lines[j]) && c.length < 5) c.push(lines[j++]);
  const consignee = partyFromLines(c, countryOf(lines[j]));
  const description = String(lines[j + 1] || '').replace(/\.$/, '');
  const item = { description, packageCode: '', packages: null, gross: kg(/TOTAL GROSS WEIGHT\s*:\s*([\d.,]+)\s*KG/i), net: kg(/TOTAL NETT? WEIGHT\s*:\s*([\d.,]+)\s*KG/i), hs: '' };
  item.name = baseName(item);
  return { sender, consignee, mrn: '', plates: '', items: description ? [item] : [], from: 'packing list' };
}

// Goods of an EU truck from the saved packing list; pallets from the CMR scan ("2 pallet").
async function readPackingList(t) {
  const f = (t.files || []).find(x => x.source === 'client' && /packing\s*list/i.test(x.filename));
  if (!f) { note(t, 'No transit document and no packing list — goods not read, check the files'); return; }
  try {
    const tr = parsePackingList(await pdfText(fs.readFileSync(path.join(truckDir(t.id), f.name))));
    if (!tr || !tr.items.length) { note(t, `${f.filename}: goods not read`); return; }
    const lines = [];
    for (const g of (t.files || []).filter(x => x.source === 'dispatch' || (x.source === 'client' && /^scan/i.test(x.filename)))) {
      try { (await ocrFile(t, g.name)).forEach(p => lines.push(...p)); } catch { /* noted by readMarkets */ }
    }
    const pal = lines.map(l => l.match(/^(\d{1,2})\s*pal+et+s?\b/i)).find(Boolean);
    if (pal && tr.items.length === 1) tr.items[0].packages = Number(pal[1]);
    t.transit = tr;
    note(t, `Packing list: ${tr.sender?.name || '?'} (${tr.sender?.country || '?'}) → ${tr.consignee?.name || '?'}; ${tr.items.map(x => `${x.description}, ${x.packages ?? '?'} pal., ${x.gross ?? '?'} kg`).join('; ')} — no HS code on it, check`);
    await readMarkets(t);
  } catch (err) { note(t, `Packing list not read: ${err.message}`); }
}

// EU or not: by the sender's country on the transit document. No transit document at all means
// no T1, so EU goods. The operator can switch it on the dashboard (euByHand).
function setEu(t) {
  if (t.euByHand) return;
  const tad = (t.files || []).some(f => f.source === 'client' && /^tadreport/i.test(f.filename));
  const c = t.transit?.sender?.country;
  t.eu = tad ? !!(c && EU.has(c)) : true;
  note(t, t.eu ? `EU goods (${tad ? `sender in ${c}` : 'no transit document'}): no invoice reply, no BDK` : `Non-EU goods (sender in ${c || '?'}): invoice reply and BDK`);
}

// ── Mail ─────────────────────────────────────────────────────────────────────
const DISPATCH = [TERMINAL_EMAILS.roro, TERMINAL_EMAILS.kkt];
const plainSubject = subject => String(subject || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const isReply = subject => /^(re|fw|fwd|aw|ats)\s*:/i.test(String(subject || '').trim());
// "ANT VARTU", "Ant vartų 2", also as a reply/forward ("RE: ANT VARTU 3").
const isAntVartu = subject => /^ant vartu\b/.test(plainSubject(subject).replace(/^((re|fw|fwd|aw|ats)\s*:\s*)+/, ''));

async function fetchParsed(client, uid) {
  const m = await client.fetchOne(String(uid), { source: true }, { uid: true });
  return m && m.source ? simpleParser(m.source) : null;
}
const pdfs = parsed => (parsed.attachments || []).filter(a => /\.pdf$/i.test(a.filename || ''));
const mailInfo = (uid, p) => ({
  uid: String(uid), messageId: p.messageId || '', subject: p.subject || '', date: (p.date || new Date()).toISOString(),
  from: p.from?.text || '', fromAddress: (p.from?.value?.[0]?.address || '').toLowerCase(),
});

// The dispatch's emails of the last 3 days that carry a PDF, each read once (owner, 2026-12-07:
// a truck is matched by the Yara number on the dispatch's scan, "usually named ANT VARTU"):
// - the scan carries the number of a truck we have → its files are added to that truck, whatever
//   the subject ("RE: ANT VARTU 3" with one more scan);
// - an ANT VARTU email with a new number (or no number read, not a reply) → a new truck.
// Read message ids are kept in the store (seenDispatch) so a scan is OCR'd once.
const hasPdf = node => !!node && (/\.pdf$/i.test(node.dispositionParameters?.filename || node.parameters?.name || '') || (node.childNodes || []).some(hasPdf));

async function catchNew(client, data, log) {
  const since = new Date(Date.now() - 3 * 864e5);
  const uids = new Set();
  for (const from of DISPATCH) for (const u of await client.search({ since, from }, { uid: true }) || []) uids.add(u);
  const known = new Set([...(data.seenDispatch || []), ...data.trucks.flatMap(t => [t.antVartu?.messageId, ...(t.moreDispatch || []).map(m => m.messageId)])]);
  const markSeen = id => {
    known.add(id);
    const fresh = load();
    fresh.seenDispatch = [...(fresh.seenDispatch || []), id].slice(-500);
    save(fresh);
  };
  for (const uid of [...uids].sort((a, b) => a - b)) {
    const head = await client.fetchOne(String(uid), { envelope: true, bodyStructure: true }, { uid: true });
    const mid = head?.envelope?.messageId;
    if (!head || !mid || known.has(mid)) continue;
    if (!hasPdf(head.bodyStructure)) { markSeen(mid); continue; }
    const p = await fetchParsed(client, uid);
    if (!p) continue;
    const info = mailInfo(uid, p);
    if (!DISPATCH.includes(info.fromAddress)) { markSeen(mid); continue; }
    let n = null, readError = null, from = null;
    try {
      for (const a of pdfs(p)) {
        n = findCmrNumber((await ocrPdf(a.content)).flat());
        if (n) { from = a.filename; break; }
      }
    } catch (err) { readError = err.message; }
    const ant = isAntVartu(info.subject);
    const fresh = load();
    const existing = n && fresh.trucks.find(t => t.cmrNumber === n);
    if (existing) {
      for (const a of pdfs(p)) addFile(existing, 'dispatch', a.filename, a.content);
      (existing.moreDispatch = existing.moreDispatch || []).push(info);
      note(existing, `More from the dispatch: "${info.subject}" ${info.date.slice(11, 16)} UTC, ${pdfs(p).length} PDF(s), LT ${n} on ${from}`);
      existing.updatedAt = new Date().toISOString();
      const mine = data.trucks.find(t => t.id === existing.id);   // keep this pass's copy in step
      if (mine) { mine.files = existing.files; mine.moreDispatch = existing.moreDispatch; }
      save(fresh);
      log(`Incoming truck LT ${n}: more from the dispatch — ${info.subject}`);
    } else if (ant && (n || !isReply(info.subject))) {
      const t = { id: `in-${info.date.slice(0, 10).replace(/-/g, '')}-${uid}`, createdAt: new Date().toISOString(), antVartu: info, files: [], kipis: {}, history: [] };
      for (const a of pdfs(p)) addFile(t, 'dispatch', a.filename, a.content);
      note(t, `ANT VARTU from ${info.fromAddress}, ${pdfs(p).length} PDF(s)`);
      if (n) { t.cmrNumber = n; note(t, `CMR number LT ${n} read from ${from}`); }
      else note(t, readError ? `Reading the scans failed: ${readError}` : 'No CMR number found on the scans — type it on the dashboard');
      if (!fresh.trucks.some(x => x.id === t.id)) { fresh.trucks.push(t); save(fresh); }
      data.trucks.push(t);
      log(`Incoming truck: ${info.subject} ${info.date.slice(11, 16)} → ${t.cmrNumber ? 'LT ' + t.cmrNumber : 'CMR number not read'}`);
    }
    if (!readError || ant) markSeen(mid);   // a scan that failed to read is tried again next time
  }
}

// Yara's documents for a truck's CMR number; then the transit data and the invoice.
async function findClientDocs(client, t, log) {
  const since = new Date(Date.now() - 60 * 864e5);
  const uids = new Set();
  for (const key of ['body', 'subject']) for (const u of await client.search({ since, [key]: t.cmrNumber }, { uid: true }) || []) uids.add(u);
  let best = null;
  for (const uid of [...uids].sort((a, b) => b - a)) {
    const p = await fetchParsed(client, uid);
    if (!p) continue;
    const info = mailInfo(uid, p);
    if (!/@yara\.com$/.test(info.fromAddress)) continue;
    const files = pdfs(p);
    // Only an email with documents counts: on 2026-12-07 a "YARA VITA 2026" email that only
    // mentioned the number (no PDF) was taken a minute before the real "PO … DOCS" email arrived.
    if (!files.length) continue;
    if (!files.some(a => /^scan/i.test(a.filename)) && best) continue;
    best = { info, files };
    if (files.some(a => /^scan/i.test(a.filename))) break;
  }
  if (!best) return;
  t.clientEmail = best.info;
  for (const a of best.files) addFile(t, 'client', a.filename, a.content);
  note(t, `Yara's documents: "${best.info.subject}" (${best.files.length} PDF)`);
  log(`Incoming truck LT ${t.cmrNumber}: Yara's documents found — ${best.info.subject}`);

  const tad = best.files.find(a => /^tadreport/i.test(a.filename));
  if (tad) {
    try {
      t.transit = parseTad(await pdfText(tad.content));
      if (!t.plates && t.transit.plates) t.plates = t.transit.plates;
      note(t, `Transit document: MRN ${t.transit.mrn || '?'}, ${t.transit.items.length} item(s), plates ${t.transit.plates || '?'}`);
    } catch (err) { note(t, `Transit document not read: ${err.message}`); }
    if (t.transit) await readMarkets(t);
  }
  if (!tad) await readPackingList(t);
  setEu(t);
  const scan = best.files.find(a => /^scan/i.test(a.filename));
  if (scan) await cutInvoice(t, scan.content, t.files.find(f => f.source === 'client' && f.filename === scan.filename)?.name);
}

async function cutInvoice(t, scanBuffer, fileName) {
  try {
    const pages = fileName ? await ocrFile(t, fileName) : await ocrPdf(scanBuffer);
    const hits = pages.map((lines, i) => {
      const m = lines.join('\n').match(/^\s*Invoice\s+(\d{8,11})\s*$/im);
      return m ? { page: i, number: m[1] } : null;
    }).filter(Boolean);
    if (!hits.length) { note(t, "No invoice page found in Yara's scan"); return; }
    const src = await PDFDocument.load(scanBuffer);
    const out = await PDFDocument.create();
    const [pg] = await out.copyPages(src, [hits[0].page]);
    out.addPage(pg);
    addFile(t, 'ours', 'saskaita.pdf', Buffer.from(await out.save()), `saskaita.pdf (Invoice ${hits[0].number})`);
    t.invoice = { number: hits[0].number, page: hits[0].page + 1, file: 'ours__saskaita.pdf' };
    note(t, `Invoice ${hits[0].number} cut from page ${hits[0].page + 1} of the scan${hits.length > 1 ? ` (${hits.length} invoice pages — check)` : ''}`);
  } catch (err) { note(t, `Cutting the invoice failed: ${err.message}`); }
}

// Our reply already in the thread (sent by hand, or before PortSystem knew the truck)?
async function findReply(client, t) {
  const since = new Date(Date.parse(t.antVartu.date) - 864e5);
  const uids = await client.search({ since, from: OUR_ADDRESS, subject: 'vart' }, { uid: true }) || [];
  for (const uid of uids) {
    const p = await fetchParsed(client, uid);
    if (p && p.inReplyTo && p.inReplyTo === t.antVartu.messageId) {
      t.reply = { sentAt: (p.date || new Date()).toISOString(), to: p.to?.text || '', by: 'found in the mailbox' };
      note(t, `Reply already in the thread (${t.reply.sentAt.slice(11, 16)} UTC)`);
      return;
    }
  }
}

// What a scan found, written into the store as it is now — an operator's edit made while the
// mailbox was being read is kept.
function mergeScanned(t, had) {
  const fresh = load();
  const x = fresh.trucks.find(y => y.id === t.id);
  if (!x) return;
  for (const k of ['clientEmail', 'transit', 'invoice']) if (t[k] && !x[k]) x[k] = t[k];
  if (t.eu !== undefined && !x.euByHand && x.eu === undefined) x.eu = t.eu;
  if (t.reply?.sentAt && !x.reply?.sentAt) x.reply = t.reply;
  if (!x.plates && t.plates) x.plates = t.plates;
  const names = new Set((x.files || []).map(f => f.name));
  x.files = [...(x.files || []), ...(t.files || []).filter(f => !names.has(f.name))];
  x.history = [...(x.history || []), ...(t.history || []).slice(had)];
  x.done = isDone(x) || !!x.doneByHand;
  if (x.done && !x.doneAt) x.doneAt = new Date().toISOString();
  save(fresh);
}

let scanning = null;
// One pass: catch new ANT VARTU emails, then move every open truck along. Read-only on the mailbox.
function scan({ log = console.log } = {}) {
  if (scanning) return scanning;
  scanning = (async () => {
    const data = load();
    await withClient(async client => {
      await client.mailboxOpen('INBOX', { readOnly: true });
      await catchNew(client, data, log);
      for (const t of data.trucks.filter(x => !x.done)) {
        const had = (t.history || []).length;
        if (t.cmrNumber && !t.clientEmail) await findClientDocs(client, t, log);
        else if (t.clientEmail && t.eu === undefined && !t.euByHand) {   // caught before EU/non-EU existed
          if (!t.transit) await readPackingList(t);
          setEu(t);
        }
        if (!t.eu && !t.reply?.sentAt) await findReply(client, t);
        mergeScanned(t, had);
      }
    });
    return data.trucks.length;
  })().finally(() => { scanning = null; });
  return scanning;
}

// ── Operator's edits ─────────────────────────────────────────────────────────
const KIPIS_RE = { VZT: /^\d{6}-\d{6}-VZT$/, PRK: /^\d{6}-\d{6}-PRK$/, BDK: /^\d{6}-\d{6}-BDK$/ };

function edit(id, body = {}) {
  return view(update(id, t => {
    if (body.cmrNumber !== undefined) {
      const n = String(body.cmrNumber).replace(/\D/g, '');
      if (n && !/^45\d{8}$/.test(n)) throw new Error('A Yara CMR number is 10 digits starting 45, e.g. LT 4503470820.');
      if (n !== (t.cmrNumber || '')) { t.cmrNumber = n || null; delete t.clientEmail; delete t.invoice; delete t.transit; if (!t.euByHand) delete t.eu; note(t, `CMR number set by hand: ${n || '(none)'}`); }
    }
    if (body.plates !== undefined) t.plates = String(body.plates).toUpperCase().replace(/\s+/g, '').slice(0, 40);
    for (const k of DOC_TYPES) {
      if (body.kipis?.[k] === undefined) continue;
      const v = String(body.kipis[k]).trim().toUpperCase();
      if (v && !KIPIS_RE[k].test(v)) throw new Error(`${k} number looks like 261207-003322-${k}.`);
      if (v !== (t.kipis[k] || '')) {
        t.kipis[k] = v || undefined;
        if (t.kipisStatus) delete t.kipisStatus[k];   // a number typed by hand: its status is read again
        if (t.kipisBy) delete t.kipisBy[k];
        note(t, `${k} ${v || 'cleared'}`);
      }
    }
    if (Array.isArray(body.items) && t.transit) {
      body.items.forEach((it, i) => {
        const x = t.transit.items[i];
        if (!x || !it) return;
        for (const k of ['gross', 'packages']) {   // the packing list and the CMR can differ (EU goods)
          if (it[k] === undefined || it[k] === '') continue;
          const n = Number(String(it[k]).replace(',', '.'));
          if (!(n > 0)) throw new Error(`${k} must be a positive number.`);
          if (n !== x[k]) { x[k] = n; note(t, `${k === 'gross' ? 'Gross kg' : 'Pallets'} of ${x.name} set by hand: ${n}`); }
        }
        if (it.hs !== undefined && it.hs !== '') {
          const hs = String(it.hs).replace(/\D/g, '').slice(0, 6);
          if (hs.length !== 6) throw new Error('The HS code is 6 digits, e.g. 310560.');
          if (hs !== x.hs) { x.hs = hs; note(t, `HS code of ${x.name} set by hand: ${hs}`); }
        }
        if (it.name === undefined) return;
        const v = String(it.name).trim().slice(0, 80);
        if (v !== x.name) { x.name = v; x.nameByHand = true; note(t, `Goods name set by hand: ${v}`); }
      });
    }
    if (body.consigneeShort !== undefined && t.transit?.consignee) t.transit.consignee.short = String(body.consigneeShort).trim().slice(0, 80);
    if (body.eu !== undefined && !!body.eu !== !!t.eu) {
      t.eu = !!body.eu; t.euByHand = true;
      note(t, t.eu ? 'Set to EU goods by hand: no invoice reply, no BDK' : 'Set to non-EU goods by hand: invoice reply and BDK');
    }
    if (body.doneByHand !== undefined) { t.doneByHand = !!body.doneByHand; note(t, body.doneByHand ? 'Marked done by hand' : 'Reopened'); }
  }));
}

// ── Reply to the dispatch ────────────────────────────────────────────────────
function replyPreview(id) {
  const t = get(id);
  if (t.eu) throw new Error('EU goods: the invoice is not sent to the dispatch.');
  if (!t.invoice) throw new Error('No invoice yet.');
  const to = t.antVartu.fromAddress;
  if (!DISPATCH.includes(to)) throw new Error(`The ANT VARTU email came from ${to}, not a terminal dispatch address — not replying.`);
  return { to: [to], cc: [OUR_ADDRESS], subject: /^re:/i.test(t.antVartu.subject) ? t.antVartu.subject : `RE: ${t.antVartu.subject}`, text: REPLY_TEXT, attachment: t.invoice.file, sentAt: t.reply?.sentAt || null };
}

async function sendReply(id, { text } = {}) {
  const t = get(id);
  if (t.reply?.sentAt) throw new Error(`Already sent ${t.reply.sentAt}.`);
  const pv = replyPreview(id);
  const dispatchEmail = require('./dispatchEmail');
  const { sendRaw } = require('./smtpSend');
  const from = process.env.IMAP_USER;
  const raw = dispatchEmail.buildMime({
    from, to: pv.to, cc: pv.cc, subject: pv.subject, inReplyTo: t.antVartu.messageId,
    ...dispatchEmail.withSignature(String(text || pv.text).trim() || pv.text),
    attachments: [{ filename: 'saskaita.pdf', buffer: fs.readFileSync(filePath(id, pv.attachment)) }],
  });
  const server = await sendRaw(raw, { from, recipients: [...pv.to, ...pv.cc] });
  return view(update(id, x => {
    x.reply = { sentAt: new Date().toISOString(), to: pv.to.join(', '), cc: pv.cc.join(', '), by: 'dashboard' };
    note(x, `Invoice sent to ${pv.to.join(', ')} (${String(server).slice(0, 40)})`);
  }));
}

// ── Title Page ───────────────────────────────────────────────────────────────
async function makeTitlePage(id) {
  const t = get(id);
  const { renderTitlePage } = require('./titlePage');
  const tr = t.transit || {};
  const c = tr.consignee || {};
  const buffer = await renderTitlePage({
    date: new Date(t.antVartu?.date || t.createdAt).toLocaleDateString('sv-SE'),
    plates: t.plates || tr.plates || '',
    sender: tr.sender ? `${tr.sender.name} / ${tr.sender.country}` : '',
    // An all-caps name from the TAD ("YARA LIETUVA UAB") is recased; a name already written in
    // mixed case (packing list: "Yara Suomi Oy GEE Klaipeda") is kept as Yara wrote it.
    receiver: `UAB BPA / LIETUVA${c.name ? ` (${c.name === c.name.toUpperCase() ? titleCase(c.name).replace(/\b(Uab|Oy|Ab|Sia|As)\b/g, m => m.toUpperCase()) : c.name}, ${COUNTRY_LT[c.country] || c.country})` : ''}`,
    bdk: t.eu ? '' : t.kipis?.BDK || '',
    eu: !!t.eu,
    items: (tr.items || []).map(i => ({ name: i.name, packing: 'PU', places: i.packages, gross: i.gross })),
  });
  return view(update(id, x => {
    addFile(x, 'ours', 'Title Page.pdf', buffer, 'Title Page');
    x.titlePage = { at: new Date().toISOString(), file: 'ours__Title Page.pdf', bdk: x.eu ? null : x.kipis?.BDK || null, eu: !!x.eu };
    note(x, `Title Page made${x.eu ? ' (EU goods, no status line)' : x.kipis?.BDK ? '' : ' (no BDK number yet)'}`);
  }));
}

// ── The PRK to the dispatch (owner, 2026-12-07) ──────────────────────────────
// Like a loading truck's dispatch email: a new email to the terminal with the PRK PDF, sent only on
// the operator's Send. Recipients only from the routing table (terminals.js), Cc terminal@bpa.lt.
// The PRK PDF is fetched from KIPIS by the server (it needs the KIPIS lock) and kept with the truck.
function attachPrk(id, { number, buffer }) {
  return view(update(id, t => {
    const name = addFile(t, 'ours', `${number}.pdf`, buffer, `PRK ${number}`);
    t.prkPdf = { number, file: name, at: new Date().toISOString() };
    note(t, `PRK ${number} PDF saved`);
  }));
}

function dispatchDraft(t) {
  const items = t.transit?.items || [];
  const places = items.reduce((n, i) => n + (Number(i.packages) || 0), 0);
  const kg = items.reduce((n, i) => n + (Number(i.gross) || 0), 0);
  const earlier = t.dispatch?.sentAt && t.dispatch.prk !== t.kipis?.PRK ? t.dispatch.prk : null;
  const subject = [earlier ? 'PATAISYTA' : null, t.plates, t.transit?.sender?.short || 'Yara', 'iškrovimas į sandėlį'].filter(Boolean).join(' – ');
  const text = [
    'Laba diena,',
    '',
    earlier ? `Siunčiame pataisytą prašymą krovai: ankstesnis ${earlier} anuliuotas, vietoj jo ${t.kipis?.PRK}.` : null,
    earlier ? '' : null,
    `Prašau iškrauti A/M ${t.plates || '—'} į sandėlį.`,
    `Krovinys (${t.transit?.sender?.short || 'Yara'}):`,
    ...items.map(i => `${i.name} – ${i.packages} pad., ${i.gross} kg`),
    items.length > 1 ? `Viso: ${places} pad., ${kg} kg` : null,
    '',
    `Prašymas krovai pridėtas (${t.kipis?.PRK || 'PRK'}).`,
    'Sumarkiruoti pagal atvykimo transportą, esant pažeidimams padaryti fotofiksaciją ir pranešti BPA atstovams.',
    'Po iškrovimo prašau atsiųsti perkrovimo aktą su nurodytu sandėlio numeriu.',
  ].filter(l => l !== null).join('\n');
  return { subject, text };
}

function dispatchPreview(id, terminal = 'roro') {
  const t = get(id);
  if (!t.kipis?.PRK) throw new Error('No PRK number yet.');
  if (!DISPATCH_RECIPIENTS[terminal]) throw new Error('terminal must be roro or kkt');
  const pdfOk = t.prkPdf && t.prkPdf.number === t.kipis.PRK;
  return {
    terminal, recipients: DISPATCH_RECIPIENTS, to: DISPATCH_RECIPIENTS[terminal], cc: DISPATCH_CC,
    ...dispatchDraft(t), prk: t.kipis.PRK, pdf: pdfOk ? t.prkPdf.file : null, sent: dispatchSent(t) ? t.dispatch : null,
    signature: require('./dispatchEmail').signatureHtml('/bpa-logo.png'),
  };
}

async function sendDispatch(id, { terminal = 'roro', subject, text } = {}) {
  const t = get(id);
  if (dispatchSent(t)) throw new Error(`Already sent ${t.dispatch.sentAt}.`);   // once per PRK
  const pv = dispatchPreview(id, terminal);
  if (!pv.pdf) throw new Error('The PRK PDF is not loaded — open the email again.');
  subject = String(subject || '').trim(); text = String(text || '').trim();
  if (!subject || !text) throw new Error('Subject and text are required.');
  const dispatchEmail = require('./dispatchEmail');
  const { sendRaw } = require('./smtpSend');
  const from = process.env.IMAP_USER;
  const raw = dispatchEmail.buildMime({
    from, to: pv.to, cc: pv.cc, subject, ...dispatchEmail.withSignature(text),
    attachments: [{ filename: `${pv.prk}.pdf`, buffer: fs.readFileSync(filePath(id, pv.pdf)) }],
  });
  const server = await sendRaw(raw, { from, recipients: [...pv.to, ...pv.cc] });
  fs.appendFileSync(path.resolve(__dirname, '../../data/dispatch_sent.jsonl'),
    JSON.stringify({ at: new Date().toISOString(), incoming: id, plate: t.plates, terminal, to: pv.to, prk: pv.prk, subject, server }) + '\n');
  return view(update(id, x => {
    if (x.dispatch?.sentAt) (x.dispatchEarlier = x.dispatchEarlier || []).push(x.dispatch);
    x.dispatch = { sentAt: new Date().toISOString(), terminal, to: pv.to.join(', '), prk: pv.prk, subject, by: 'dashboard' };
    note(x, `PRK ${pv.prk} sent to ${pv.to.join(', ')}`);
  }));
}

// ── KIPIS documents filled by PortSystem (KIPIS_skills/Incoming) ─────────────
// t.kipis[doc] = the number (as typed or saved); t.kipisStatus[doc] = KIPIS's status as last seen;
// t.kipisBy[doc] = 'portsystem' when PortSystem saved it.
function recordKipis(id, { doc, number, status, saved, text }) {
  return view(update(id, t => {
    t.kipisStatus = t.kipisStatus || {};
    if (number && t.kipis[doc] !== number) t.kipis[doc] = number;
    if (status) t.kipisStatus[doc] = status;
    if (saved) (t.kipisBy = t.kipisBy || {})[doc] = 'portsystem';
    if (text) note(t, text);
    t.kipisCheckedAt = new Date().toISOString();
  }));
}
function kipisProblem(id, text) {
  return view(update(id, t => {
    if (t.kipisProblem !== text) note(t, `KIPIS: ${text}`);
    t.kipisProblem = text;
    t.kipisCheckedAt = new Date().toISOString();
  }));
}
function clearKipisProblem(id) { return view(update(id, t => { delete t.kipisProblem; })); }

// Dangerous goods: a UN number on the dispatch's scans or Yara's (OCR cache), e.g. "UN3082".
function dangerousOf(t) {
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(path.join(truckDir(t.id), 'ocr.json'), 'utf8')); } catch { return null; }
  const text = Object.values(cache).flat(2).join('\n');
  const m = text.match(/\bUN\s?(\d{4})\b/);
  return m ? `UN${m[1]}` : null;
}

// Market prefixes again (after a fix in the reading, or for a truck caught before it existed).
async function rereadGoods(id) {
  const t = get(id);
  const data = load();
  const x = data.trucks.find(y => y.id === id);
  await readMarkets(x);
  x.updatedAt = new Date().toISOString();
  save(data);
  return view(x);
}

module.exports = { scan, list, get, edit, filePath, replyPreview, sendReply, makeTitlePage, attachPrk, dispatchPreview, sendDispatch, rereadGoods, recordKipis, kipisProblem, clearKipisProblem, dangerousOf, parseTad, findCmrNumber, ocrPdf, nextStep, KIPIS_COUNTRY };
