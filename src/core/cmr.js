// CMRs printed by PortSystem instead of Avilda (ROADMAP S28, owner 2026-11-11). This module fills a
// CMR for an order — every box pre-filled for the operator to check and change before printing —
// remembers what the operator confirmed (per release; per company for own cargo), keeps the
// register of issued CMRs, and draws the PDF (cmrPdf.js). Data:
//   config/cmr.json            settings, sender per seller, per-release parties, customs codes
//   data/cmr_register.jsonl    one line per printed CMR (with everything printed on it)
const fs   = require('fs');
const path = require('path');
const owners          = require('./owners');
const senderCompanies = require('./senderCompanies');
const releaseStamp    = require('./releaseStamp');
const dispatchEmail   = require('./dispatchEmail');
const { terminalFor } = require('./terminals');
const { todayString } = require('./dateManager');
const { buildCmr }    = require('./cmrPdf');

const CONFIG_PATH   = path.resolve(__dirname, '../../config/cmr.json');
const REGISTER_PATH = path.resolve(__dirname, '../../data/cmr_register.jsonl');

const loadConfig = () => JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const saveConfig = c => fs.writeFileSync(CONFIG_PATH, JSON.stringify(c, null, 2) + '\n');
const four = a => [...(a || []), '', '', '', ''].slice(0, 4);

function register() {
  try {
    return fs.readFileSync(REGISTER_PATH, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  } catch { return []; }
}

// The corner number: prefix + YYMMDD + "-" + a two-digit series for the day — AI261116-01,
// AI261116-02, … (owner, 2026-11-16; was B + MMDD + series). The next one follows the day's
// highest, so a number is not reused after a register line is removed.
function nextNumber(prefix) {
  const d = todayString();
  const stem = `${prefix}${d.slice(2, 4)}${d.slice(5, 7)}${d.slice(8, 10)}-`;
  const last = Math.max(0, ...register().filter(r => String(r.number || '').startsWith(stem)).map(r => parseInt(String(r.number).slice(stem.length), 10) || 0));
  return `${stem}${String(last + 1).padStart(2, '0')}`;
}

// "Reiso Nr. / Shipment No.: S-004786" in Baltic Agro's order email — the office's CMRs carry
// that line in box 20. With several in one email, the one written above this truck's plates.
// Only the number itself is taken from the email.
function shipmentFromText(text, plate) {
  const s = String(text || '');
  const all = [...s.matchAll(/(?:Reiso\s+Nr|Shipment\s+No)\.?\s*:\s*([A-Z]{1,3}-?\d{3,10})\b/gi)];
  if (!all.length) return '';
  const tractor = String(plate || '').split('/')[0].trim().toUpperCase();
  const at = tractor ? s.toUpperCase().indexOf(tractor) : -1;
  const above = all.filter(m => m.index < at);
  return `Reiso Nr. / Shipment No.: ${(above.pop() || all[0])[1].toUpperCase()}`;
}

// The customs code for a cargo: the saved name it matches (exact, else the release rule —
// NPK formula and words), e.g. "NPK(S) 10-13-25 (9)+Mg+Bor (YARA, FI)" → "YaraMila NPK 10-13-25".
function hsCodeFor(cargo, codes) {
  const name = dispatchEmail.cargoName(cargo).toLowerCase();
  const exact = Object.keys(codes).find(k => k.toLowerCase() === name);
  if (exact) return codes[exact];
  const hit = Object.keys(codes).find(k => owners.releaseMatches(cargo, k));
  return hit ? codes[hit] : '';
}

// "Iškrovimo vieta: Mauručiai, Šilėnų g.4, …" — the delivery place as Agrokoncernas writes it
// (in the email for new farmers, on their važtaraštis otherwise). Returns '' when none.
// S55 (owner, 2026-11-12): "Išsikrovimo vieta:" with the address on the NEXT line (UHB Agro's
// email), and an address that runs onto a second line (Agrokoncernas' važtaraštis: "…,Marijampolės"
// / "sav.,Marijampolės apskr.,Lietuva") — a following line is joined when it starts in lower case or
// the line before ends with a comma, and holds no "Label:" of its own.
function deliveryFromText(text) {
  const lines = String(text || '').split(/\r?\n/).map(s => s.replace(/\s+/g, ' ').trim());
  const LABEL = /^(?:I[sš](?:si)?krovimo (?:vieta|adresas)|Pristatymo (?:vieta|adresas)|Pristatyti)\s*[:\-]\s*(.*)$/i;
  const isLabel = l => /^[\p{L} .]{3,40}:/u.test(l);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(LABEL);
    if (!m) continue;
    let j = i, value = m[1];
    if (!value) { while (++j < lines.length && !lines[j]); value = j < lines.length && !isLabel(lines[j]) ? lines[j] : ''; }
    if (!value) continue;
    while (j + 1 < lines.length && lines[j + 1] && !isLabel(lines[j + 1]) && (/^\p{Ll}/u.test(lines[j + 1]) || /,$/.test(value))) value += (/,$/.test(value) ? ' ' : ' ') + lines[++j];
    return value.replace(/[,\s]+$/, '').replace(/,(?=\S)/g, ', ').trim();
  }
  return '';
}

// Everything a CMR for this order needs, pre-filled. releaseId picks one release when the order
// could be on several; extraText: the email body and attached PDFs' text, for the address.
async function draftFor(order, { releaseId, date, extraText = '' } = {}) {
  const c = loadConfig();
  const fileDate = date || todayString();
  const company = senderCompanies.deriveCompany(order.email?.from || '');
  const { own, releases } = await releaseStamp.releasesFor(order).catch(() => ({ own: false, releases: [] }));
  const release = releases.find(r => r.id === releaseId) || (releases.length === 1 ? releases[0] : releases.find(r => r.remainingKg > 0) || releases[0] || null);

  // Saved parties: this release's, else the company's (own cargo / no release), else the
  // nearest: the same seller's sender, the same buyer's last release.
  const key = release ? release.id : `company:${company}`;
  const saved = (release ? c.releases[release.id] : c.companies[company]) || {};
  const sameBuyer = release && Object.entries(c.releases).find(([id, v]) => id !== release.id && v.buyer && v.buyer === releaseBuyer(release));
  const seller = release ? release.seller : '';
  const sender = saved.sender || (seller && c.sellers[seller]?.sender) || (own ? c.companies[company]?.sender : null) || [];
  const consignee = saved.consignee || sameBuyer?.[1].consignee || [release ? releaseBuyer(release) : company, '', '', 'Lietuva'];
  // S55 (owner, 2026-11-12): where THIS truck unloads, read from its email or važtaraštis, comes
  // first — for every truck, not only own cargo; what was saved for the release / company is the
  // fallback when the documents name no place.
  const textDelivery = order.unloading || deliveryFromText(`${order.email?.subject || ''}\n${extraText}`);
  // A place that is only a street address ("Taikos pr. 108B, LT-51165 Kaunas") on a release's
  // truck is the buyer's own: the office writes the buyer on the first row and the address under
  // it (its Rotogran CMRs, 2026-11-10). A farm's name and address is split over the rows as is.
  const bareAddress = release && textDelivery && /\d/.test(textDelivery.split(',')[0]) && consignee[0];
  const delivery = bareAddress ? { place: consignee[0], address: textDelivery, extra: '' }
    : splitDelivery(textDelivery ? { place: textDelivery, address: '', extra: '' }
      : saved.delivery || sameBuyer?.[1].delivery || { place: '', address: '', extra: '' });

  const bagKg = require('../../KIPIS_skills/PRK/navigateToCargo').getBagKg(order.cargo);
  const net = Number(order.weight) || 0;
  const bags = !order.bulk && net ? Math.round(net / bagKg) : 0;
  const gross = Number(order.grossWeight) || (net ? net + bags : 0);
  const name = dispatchEmail.cargoName(order.cargo);
  // Box 6–9 as Avilda writes it (owner, 2026-11-13, HBU731): "26 big bags   NPK TRĄŠOS" /
  // "YaraMila NPK 18-11-13(7), 600 kg BB (UKI)" / "Netto 15600 kg". The full product line the
  // operator last printed for this cargo is reused (goodsNames), else it is built from the name.
  // The remembered line carries the bag size it was printed with; this truck's own goes in
  // (none for bulk), so a 500 kg load never prints "600 kg BB".
  const remembered = (c.goodsNames || {})[name];
  const product = remembered ? withBag(remembered, order.bulk ? 0 : bagKg) : goodsName(name, order.bulk ? 0 : bagKg);
  const kind = /\bNPK\b/i.test(product) ? 'NPK TRĄŠOS' : 'TRĄŠOS';
  // Bulk as the office's CMRs have it (Rotogran, 2026-11-10): the release number as the mark
  // under box 6, then "Bulk (birios trąšos) - <product>"; no net line (gross is the weighed load).
  const mark = release && /^\d[\d-]{3,}$/.test(release.id) ? release.id : '';
  const goods = order.bulk
    ? [mark, `Bulk (birios trąšos) - ${product}`]
    : [`${bags ? `${bags} big bags ` : ''}${kind}`, product, net ? `Netto ${net} kg` : ''];

  // Where it loads follows the terminal the dispatch email goes to (owner, 2026-11-16): KKT —
  // Perkėlos g. 8, Ro-Ro — Minijos g. 180. Fixed in config/cmr.json; printing does not change it.
  const terminal = terminalFor({ vessel: order.loadsFrom?.vessel || release?.vessel || '', cargo: order.cargo });
  const loading = c.settings.loading[terminal] || { place: '', address: '' };
  const driver = (dispatchEmail.excelRow(fileDate, order.plateNorm) || {}).Driver || '';

  return {
    orderId: order.id, plate: order.plate, key, own, company, terminal,
    releases: releases.map(r => ({ id: r.id, text: r.text, vessel: r.vessel, remainingKg: r.remainingKg })),
    releaseId: release ? release.id : null,
    cmr: {
      number: nextNumber(c.settings.prefix || 'B'),
      sender: four(sender).map(tidy), consignee: four(consignee).map(tidy), carrier: four(saved.carrier).map(tidy),
      delivery: { place: tidy(delivery.place), address: tidy(delivery.address), extra: tidy(delivery.extra) },
      loading: { place: loading.place, address: loading.address, date: todayString() },
      reservations: c.settings.reservations, documents: release ? release.text : '',
      goods: goods.filter(Boolean).map((text, i) => ({ text, indent: i > 0 })),
      statNo: hsCodeFor(order.cargo, c.hsCodes || {}), grossKg: gross ? String(gross) : '',
      instructions: (order.bulk && c.settings.instructionsBulk) || c.settings.instructions,
      special: shipmentFromText(extraText, order.plate),
      establishedIn: c.settings.establishedIn, date: todayString(),
      driver, plates: String(order.plate || '').replace(/\/+/g, '/'),
    },
  };
}

// Box 3 over its three rows, as Avilda prints it (owner, 2026-11-13, HBU731): a one-line
// "UAB Baltic Agro, Pramonės 11, Pakruojis" → place "UAB Baltic Agro", address "Pramonės 11",
// extra "Pakruojis" (anything after the third part stays on the last row). Only a delivery with
// the address and extra rows both empty is split; one the operator already laid out is kept.
function splitDelivery(d) {
  const place = String(d.place || '').trim();
  if (d.address || d.extra || !place.includes(',')) return d;
  const parts = place.split(/\s*,\s*/).filter(Boolean);
  if (parts.length < 2) return d;
  return { place: parts[0], address: parts[1], extra: parts.slice(2).join(', ') };
}

// "YaraMila 18-11-13", 600 → "YaraMila NPK 18-11-13, 600 kg BB". "NPK" is added only to a
// three-nutrient formula with no NPK already in the name (0-20-20 is a PK fertiliser).
function goodsName(name, bagKg) {
  let s = String(name || '').trim();
  const f = s.match(/\b(\d{1,2})-(\d{1,2})-(\d{1,2})\b/);
  if (f && !/\bNPK/i.test(s) && f.slice(1).every(n => Number(n) > 0)) s = s.replace(f[0], `NPK ${f[0]}`);
  return s && bagKg ? `${s}, ${bagKg} kg BB` : s;
}

// A remembered product line with this truck's bag size: "…, 600 kg BB (UKI)" + 500 →
// "…, 500 kg BB (UKI)"; for bulk (0) the bag part is dropped. A line naming no bag is kept.
function withBag(line, bagKg) {
  const BAG = /,?\s*\b\d{3,4}\s*kg\s*BB\b/i;
  return String(line || '').replace(BAG, bagKg ? `, ${bagKg} kg BB` : '').replace(/\s+/g, ' ').trim();
}

// Names and addresses written one way on every CMR, whatever the email or the saved line had:
// single spaces, a space after a comma, and "g.4" → "g. 4" (street-type abbreviations).
function tidy(s) {
  return String(s || '')
    .replace(/\s+/g, ' ')
    .replace(/\s+,/g, ',').replace(/,(?=[^\s\d])/g, ', ')
    .replace(/(^|\s)(g|pl|al|pr|skg|kel|a|k)\.(?=\d)/giu, '$1$2. ')
    .trim();
}

function releaseBuyer(release) {
  return (release && release.buyer) || '';
}

// Print: draw the PDF, write the register line, and remember what the operator confirmed.
async function issue({ order, key, releaseId, terminal, cmr, remember = true }) {
  const pdf = await buildCmr(cmr);
  const entry = { at: new Date().toISOString(), number: cmr.number, orderId: order.id, plate: order.plate, terminal: terminal || null, bulk: !!order.bulk, releaseId: releaseId || null, consignee: cmr.consignee[0], delivery: cmr.delivery.place, goods: cmr.goods.map(g => g.text).join(' / '), grossKg: cmr.grossKg, cmr };
  fs.appendFileSync(REGISTER_PATH, JSON.stringify(entry) + '\n');
  if (remember) {
    const c = loadConfig();
    const parties = { sender: cmr.sender, consignee: cmr.consignee, delivery: cmr.delivery, carrier: cmr.carrier };
    const row = releaseId && (await owners.fetchReleases().catch(() => [])).find(r => r.numbers.map(n => n.value).join('|') === releaseId);
    if (key && key.startsWith('company:')) c.companies[key.slice(8)] = parties;
    else if (key) c.releases[key] = { ...(c.releases[key] || {}), ...parties, ...(row ? { buyer: row.buyer } : {}) };
    const seller = row && row.seller;
    if (seller && cmr.sender.some(Boolean)) c.sellers[seller] = { ...(c.sellers[seller] || {}), sender: cmr.sender };
    const name = dispatchEmail.cargoName(order.cargo);
    if (name && cmr.statNo) c.hsCodes = { ...(c.hsCodes || {}), [name]: cmr.statNo };
    // The product line (2nd goods line) as the operator printed it, for this cargo's next CMR.
    const productLine = (cmr.goods[1] && cmr.goods[1].text || '').trim();
    if (name && productLine && !/^netto\b/i.test(productLine)) c.goodsNames = { ...(c.goodsNames || {}), [name]: productLine };
    saveConfig(c);
  }
  return { pdf, entry };
}

// A printed CMR again, exactly as it was (from the register).
async function reprint(number) {
  const e = register().reverse().find(r => r.number === number);
  return e ? buildCmr(e.cmr) : null;
}

// The CMRs printed for one order, newest first.
const forOrder = orderId => register().filter(r => r.orderId === orderId).reverse();

// How many copies go in the file: 1 of each (owner, 2026-11-17; was CMR Ro-Ro 5 / KKT 1). More
// paper copies are set in the print dialog. PRK — 1, bulk too (owner, 2026-11-12).
const copiesOf = () => ({ cmr: 1, prk: 1 });

// One PDF to print in one go: the CMR × its copies, then the PRK × its copies.
async function printPack(parts) {
  const { PDFDocument } = require('pdf-lib');
  const out = await PDFDocument.create();
  for (const { buffer, copies } of parts) {
    if (!buffer || !copies) continue;
    const src = await PDFDocument.load(buffer);
    for (let i = 0; i < copies; i++) for (const p of await out.copyPages(src, src.getPageIndices())) out.addPage(p);
  }
  return Buffer.from(await out.save());
}

module.exports = { draftFor, issue, reprint, register, forOrder, copiesOf, printPack, deliveryFromText, shipmentFromText, hsCodeFor, goodsName, splitDelivery, withBag, tidy };
