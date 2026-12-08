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
  return deliveryDetails(text).place;
}

// The unloading place and its phone (owner, 2026-11-27: "a phone number if one is present for the
// unloading place in the email … make sure the phone number is for unloading place and not just
// one from the sender's signature"). A phone is taken only from the delivery block itself:
//   - inside the address ("…, tel. +370 …"),
//   - a contact line directly under the address, no empty line between ("Kontaktas: Vilmantas
//     Vinickas +37069881182" — Autovesta's CMR instructions, 2026-07-14),
//   - the "Pristatymo_kontaktas" column of Agrochema's order table (2026-07-10) — never its
//     "Vadybininko_Tel" (the manager) nor the "info" line (the driver).
// A signature, the driver's line or any other phone in the email is never read. { place, phone }.
const CONTACT_LINE = /^(?:kontakt\p{L}*(?:\s+asmuo)?|tel(?:efonas)?|mob(?:ilus)?|phone|contact(?:\s+person)?)(?!\p{L})/iu;
const TEL_IN = /[,;\s]*\b(?:tel(?:efonas|\.)?|mob(?:\.|ilus)?|phone|kontakt\w*)\s*[.:]?\s*(\+?\d[\d ()-]{6,}\d)/i;
function phoneOf(s) {
  const m = String(s || '').replace(/<tel:[^>]*>/gi, '').match(/(\+?\(?\d[\d ()-]{6,}\d)/);
  if (!m) return '';
  let p = m[1].replace(/[\s()-]/g, '');
  if (p.replace(/\D/g, '').length < 8) return '';
  if (/^370\d{8}$/.test(p)) p = '+' + p;
  return p;
}
function deliveryDetails(text) {
  const lines = String(text || '').split(/\r?\n/).map(s => s.replace(/\s+/g, ' ').trim());
  const LABEL = /^(?:Gav[eė]jas\s*\/\s*)?(?:I[sš](?:si)?krovimo (?:vieta|adresas)|Pristatymo (?:vieta|adresas)|Pristatyti)\s*[:\-]\s*(.*)$/i;
  const isLabel = l => /^[\p{L} .]{3,40}:/u.test(l);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(LABEL);
    if (!m) continue;
    let j = i, value = m[1];
    if (!value) { while (++j < lines.length && !lines[j]); value = j < lines.length && !isLabel(lines[j]) ? lines[j] : ''; }
    if (!value) continue;
    while (j + 1 < lines.length && lines[j + 1] && !isLabel(lines[j + 1]) && (/^\p{Ll}/u.test(lines[j + 1]) || /,$/.test(value))) value += ' ' + lines[++j];
    let phone = '';
    const tel = value.match(TEL_IN);
    if (tel) { phone = phoneOf(tel[1]); value = value.replace(tel[0], ''); }
    // Contact lines right under the address (no empty line between); anything else ends the block.
    for (let k = j + 1; !phone && k < lines.length && k <= j + 3 && lines[k]; k++) {
      if (CONTACT_LINE.test(lines[k]) || /^\+?\d[\d ()-]{6,}\d$/.test(lines[k])) phone = phoneOf(lines[k]);
      else break;
    }
    return { place: value.replace(/<tel:[^>]*>/gi, '').replace(/[,\s]+$/, '').replace(/,(?=\S)/g, ', ').trim(), phone };
  }
  // Agrochema's table: the column names one per line, then the values one per line, same order.
  const h = lines.findIndex(l => /^Pristatymo[_ ]adresas$/i.test(l));
  if (h >= 0) {
    let a = h; while (a > 0 && lines[a - 1]) a--;
    let b = h; while (b + 1 < lines.length && /^[\p{L}]+_[\p{L}_]+$/u.test(lines[b + 1])) b++;
    const headers = lines.slice(a, b + 1);
    const values = lines.slice(b + 1, b + 1 + headers.length);
    if (values.length === headers.length && values.every(Boolean)) {
      const col = re => values[headers.findIndex(x => re.test(x))] || '';
      const place = col(/^Pristatymo[_ ]adresas$/i).replace(/,(?=\S)/g, ', ').trim();
      if (place) return { place, phone: phoneOf(col(/^Pristatymo[_ ]kontaktas$/i)) };
    }
  }
  return { place: '', phone: '' };
}

// Box 3's country (owner, 2026-11-27: "we should add the country to it"). A country the address
// already names is kept; otherwise the receiver country set for the company on the Lots page,
// else the one in the consignee's address, else Lietuva.
const COUNTRY = /(?:^|[\s,])(Lietuva|Lithuania|Latvija|Latvia|Estija|Estonia|Lenkija|Poland|Polska|Vokietija|Germany|Deutschland|Ukraina|Ukraine|Baltarusija|Belarus|Suomija|Finland|[ŠS]vedija|Sweden|Prancūzija|France|Nyderlandai|Netherlands|Danija|Denmark)(?=$|[\s,.;)])/i;
const countryIn = s => (String(s || '').match(COUNTRY) || [])[1] || '';
function countryFor(company, consignee) {
  return owners.receiverCountryFor(company) || (consignee || []).map(countryIn).find(Boolean) || 'Lietuva';
}

// The country and phone written into box 3's rows: the country on the Šalis/Country row when it
// is free (Avilda: "Marijampolė, Gamyklų g. 5" / "Lietuva"), else after the last address row; the
// phone on the third row ("Tel. +370…"), else after what is there. Neither is added twice.
function finishDelivery(d, { country, phone }) {
  const rows = [d.place, d.address, d.extra].map(s => String(s || '').trim());
  if (country && rows.some(Boolean) && !rows.some(countryIn)) {
    if (!rows[1]) rows[1] = country;
    else { const k = rows[2] ? 2 : 1; rows[k] = `${rows[k].replace(/[,\s]+$/, '')}, ${country}`; }
  }
  const digits = s => s.replace(/\D/g, '');
  if (phone && !rows.some(r => digits(r).includes(digits(phone).slice(-8)))) {
    rows[2] = rows[2] ? `${rows[2].replace(/[,\s]+$/, '')}, tel. ${phone}` : `Tel. ${phone}`;
  }
  return { place: rows[0], address: rows[1], extra: rows[2] };
}

// Everything a CMR for this order needs, pre-filled. releaseId picks one release when the order
// could be on several; extraText: the email body and attached PDFs' text, for the address.
async function draftFor(order, { releaseId, date, extraText = '' } = {}) {
  const c = loadConfig();
  const fileDate = date || todayString();
  const company = senderCompanies.deriveCompany(order.email?.from || '');
  const { own, releases } = await releaseStamp.releasesFor(order).catch(() => ({ own: false, releases: [] }));
  // The release the order was filed on comes first when the operator has not picked one.
  const filedOn = order.loadsFrom?.releaseNo && releases.find(r => r.id === String(order.loadsFrom.releaseNo));
  // Releases are used in order (oldest first): a release earlier than one the HELM ledger already
  // has a truck on is finished, though the stock server may still show some left (296792 after
  // NLO546 finished it; NUF141's CMR was drafted on it, owner 2026-12-02).
  const moved = owners.lastUsedIndex(releases.map(r => r.id));
  const current = moved >= 0 ? releases.slice(moved) : releases;
  const stale = r => r && releases.indexOf(r) < moved;
  let release = releases.find(r => r.id === releaseId)
    || (!stale(filedOn) && filedOn)
    || (current.length === 1 ? current[0] : current.find(r => r.remainingKg > 0) || current[0] || null);
  // A truck that finishes one release and starts the next (owner, 2026-11-27, UHB Agro's DAP:
  // GZA184//ID436 took the last 3 200 kg of 291568 and 24 080 kg of 296792): one CMR, the weight
  // per release, each marked with its release number. Proposed when the release has less left
  // than the truck and another of the order's releases holds the rest; the operator can change it.
  const split = splitFor(order, release, releases);
  if (split.switchTo) release = split.switchTo;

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
  const found = deliveryDetails(`${order.email?.subject || ''}\n${extraText}`);
  const textDelivery = order.unloading || found.place;
  // A place that is only a street address ("Taikos pr. 108B, LT-51165 Kaunas") on a release's
  // truck is the buyer's own: the office writes the buyer on the first row and the address under
  // it (its Rotogran CMRs, 2026-11-10). A farm's name and address is split over the rows as is.
  const bareAddress = release && textDelivery && /\d/.test(textDelivery.split(',')[0]) && consignee[0];
  const delivery = finishDelivery(bareAddress ? { place: consignee[0], address: textDelivery, extra: '' }
    : splitDelivery(textDelivery ? { place: textDelivery, address: '', extra: '' }
      : saved.delivery || sameBuyer?.[1].delivery || { place: '', address: '', extra: '' }),
  { country: countryFor(company, consignee), phone: found.phone });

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
  // A bulk CMR's line is "Bulk (birios trąšos) - <product>": only the product part is the name
  // (one remembered with the prefix printed it twice — DAP, 2026-11-27).
  const remembered = (c.goodsNames || {})[name] && stripBulk(c.goodsNames[name]);
  const product = remembered ? withBag(remembered, order.bulk ? 0 : bagKg) : goodsName(name, order.bulk ? 0 : bagKg);
  const kind = /\bNPK\b/i.test(product) ? 'NPK TRĄŠOS' : 'TRĄŠOS';
  // Bulk as the office's CMRs have it (Rotogran, 2026-11-10): the release number as the mark
  // under box 6, then "Bulk (birios trąšos) - <product>"; no net line (gross is the weighed load).
  // With a split the marks are the weights' release numbers (box 6, beside each weight).
  const mark = !split.parts.length && release && /^\d[\d-]{3,}$/.test(release.id) ? release.id : '';
  const ratio = net && gross ? gross / net : 1;
  const weights = split.parts.map(p => ({ release: p.id, kg: String(Math.round(p.netKg * ratio)) }));
  if (weights.length) weights[weights.length - 1].kg = String(gross - weights.slice(0, -1).reduce((s, w) => s + Number(w.kg), 0));
  // Box 5 as Avilda writes it: "Release 291568 / 296792".
  const texts = split.parts.map(p => (releases.find(r => r.id === p.id) || {}).text || `Release ${p.id}`);
  const documents = !split.parts.length ? (release ? release.text : '')
    : texts.every(t => /^Release \S+$/.test(t)) ? `Release ${split.parts.map(p => p.id).join(' / ')}` : texts.join(' / ');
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
    releaseId: release ? release.id : null, splitNote: split.note || '',
    cmr: {
      number: nextNumber(c.settings.prefix || 'B'),
      sender: four(sender).map(tidy), consignee: four(consignee).map(tidy), carrier: four(saved.carrier).map(tidy),
      delivery: { place: tidy(delivery.place), address: tidy(delivery.address), extra: tidy(delivery.extra) },
      // A truck of a later day (S64c) loads on its own day; an earlier day's truck loads today.
      loading: { place: loading.place, address: loading.address, date: fileDate > todayString() ? fileDate : todayString() },
      reservations: c.settings.reservations, documents,
      goods: goods.filter(Boolean).map((text, i) => ({ text, indent: i > 0 })),
      statNo: hsCodeFor(order.cargo, c.hsCodes || {}), grossKg: gross ? String(gross) : '', weights,
      instructions: (order.bulk && c.settings.instructionsBulk) || c.settings.instructions,
      special: shipmentFromText(extraText, order.plate),
      establishedIn: c.settings.establishedIn, date: todayString(),
      driver, plates: String(order.plate || '').replace(/\/+/g, '/'),
    },
  };
}

// What a release had left before this truck, kg net. Helm: from our own ledger (quantity − every
// line on the release, this truck's own lines given back), which counts today's trucks; the
// stock server's figure lags until the office books them. Otherwise the release list's figure.
function leftBefore(release, orderId) {
  try {
    const helmStock = require('./helmStock');
    const l = helmStock.load();
    const bal = l && helmStock.releaseBalances(l).find(r => r.release === String(release.id));
    if (bal && bal.quantityKg > 0) {
      let mine = 0;
      for (const b of l.blocks) for (const x of b.lines) if (x.orderId === orderId && String(x.contract ?? '').trim() === String(release.id)) mine += Number(x.netto) || 0;
      return bal.leftNetto + mine;
    }
  } catch { /* no ledger */ }
  return Number(release.remainingKg) || 0;
}

// { parts: [{ id, netKg }] (empty = one release), switchTo, note } — see draftFor.
function splitFor(order, release, releases) {
  const net = Number(order.loadedKg || order.weight) || 0;
  if (!release || !net || releases.length < 2) return { parts: [] };
  const left = Math.max(0, Math.round(leftBefore(release, order.id)));
  if (left >= net) return { parts: [] };
  const next = releases.filter(r => r.id !== release.id && Number(r.remainingKg) >= net - left)
    .sort((a, b) => b.remainingKg - a.remainingKg)[0];
  if (!next) return { parts: [], note: `Release ${release.id} has ${left} kg left, less than this truck's ${net} kg, and no other release of this order holds the rest` };
  if (!left) return { parts: [], switchTo: next, note: `Release ${release.id} is used up — this truck is on ${next.id}` };
  return {
    parts: [{ id: release.id, netKg: left }, { id: next.id, netKg: net - left }],
    note: `Release ${release.id} had ${left} kg left: this truck finishes it and takes ${net - left} kg of ${next.id}`,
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
  // Two parts stay on the place row, the country under them (owner's Avilda CMR DJ2711-1,
  // 2026-11-27: "Marijampolė, Gamyklų g. 5" / "Lietuva").
  if (parts.length < 3) return d;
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

const BULK_PREFIX = /^\s*Bulk\s*\(birios trąšos\)\s*-\s*/i;
const stripBulk = s => { let t = String(s || ''); while (BULK_PREFIX.test(t)) t = t.replace(BULK_PREFIX, ''); return t.trim(); };

function releaseBuyer(release) {
  return (release && release.buyer) || '';
}

// The release a printed CMR is on. Box 5 as the operator left it wins: OAN897//OP577 was drafted
// on 296792 and corrected by hand to "Release 297713" (owner, 2026-12-02). Only a box 5 naming one
// release ("Release 297713") counts; otherwise the release the draft was on.
function printedRelease(entry) {
  const m = String(entry?.cmr?.documents || '').trim().match(/^Release\s+(\d[\d-]{3,})$/i);
  return m ? m[1] : (entry?.releaseId || null);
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
    // The product line as the operator printed it, for this cargo's next CMR: the 2nd goods line,
    // or for bulk the product part of the "Bulk (birios trąšos) - …" line.
    const bulkLine = order.bulk && cmr.goods.map(g => String(g.text || '')).find(t => BULK_PREFIX.test(t));
    const productLine = (bulkLine ? stripBulk(bulkLine) : (cmr.goods[1] && cmr.goods[1].text || '')).trim();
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
  // One document, one copy: its own bytes, not re-saved. A waybill re-saved by pdf-lib printed with
  // the text shifted up and the tops of the letters cut (owner, 2026-11-30).
  const real = parts.filter(p => p.buffer && p.copies);
  if (real.length === 1 && real[0].copies === 1) return real[0].buffer;
  const { PDFDocument } = require('pdf-lib');
  const out = await PDFDocument.create();
  for (const { buffer, copies } of parts) {
    if (!buffer || !copies) continue;
    const src = await PDFDocument.load(buffer);
    for (let i = 0; i < copies; i++) for (const p of await out.copyPages(src, src.getPageIndices())) out.addPage(p);
  }
  return Buffer.from(await out.save());
}

module.exports = { draftFor, issue, printedRelease, reprint, register, forOrder, copiesOf, printPack, deliveryFromText, deliveryDetails, finishDelivery, countryFor, shipmentFromText, hsCodeFor, goodsName, splitDelivery, withBag, tidy };
