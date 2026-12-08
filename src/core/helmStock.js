const path = require('path');
const { readJson, writeJson } = require('./jsonFile');
const { todayString } = require('./dateManager');

// HELM AG stock report, kept by PortSystem (owner, 2026-11-18): what came in and went out per
// vessel / B/L / product / packing BY DOCUMENTS — the amount on site may differ. Imported once from
// "HELM AG STOCK REPORT BULK+BB.xlsx"; a Helm truck adds its line when it is marked Done; the
// Excel in the same layout is generated from here (helmStockExcel.js).

const LEDGER_PATH = path.resolve(__dirname, '../../data/helm_stock.json');
const DEFAULT_WHS = 'HELM, AG';
const HEADER = ['M/V', 'Discharged', 'B/L', 'Product code', 'Product Name', 'CD', 'CDNr.', 'Capacity', 'Qtty', 'Gross', 'Netto', 'Loading Date', 'Wagon/ Truck', 'Customer', 'Contract No.', 'Consignment', 'WHS', 'Tipas'];

function load() {
  return readJson(LEDGER_PATH, null);
}

function save(l) {
  writeJson(LEDGER_PATH, l);
}

function nextId(l, prefix) {
  l.seq = (l.seq || 0) + 1;
  return prefix + l.seq;
}

// "(600/601 kg) BB" → { net: 600, gross: 601 }; BULK / OFF-SPEC. → null
function bagOf(capacity) {
  const m = String(capacity || '').match(/\((\d+)\s*\/\s*(\d+)\s*kg\)/i);
  return m ? { net: Number(m[1]), gross: Number(m[2]) } : null;
}

const isBulk = capacity => /bulk/i.test(String(capacity || ''));
const num = v => (typeof v === 'number' ? v : (parseFloat(String(v ?? '').replace(/,/g, '')) || 0));

function balanceOf(block) {
  const out = block.lines.reduce((s, x) => ({ qtty: s.qtty + num(x.qtty), gross: s.gross + num(x.gross), netto: s.netto + num(x.netto) }), { qtty: 0, gross: 0, netto: 0 });
  if (block.balanceMode === 'sum') return out;
  const a = block.arrival || {};
  return { qtty: num(a.qtty) - out.qtty, gross: num(a.gross) - out.gross, netto: num(a.netto) - out.netto };
}

// ── Import from the hand-kept workbook ──────────────────────────────────────────────────────────

const cellValue = c => {
  let v = c.value;
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    if (v.richText) v = v.richText.map(t => t.text).join('');
    else if ('result' in v || v.formula || v.sharedFormula) v = v.result;
    else if (v.text) v = v.text;
    else if (v.error) v = null;
  }
  if (v && typeof v === 'object' && v.error) v = null;
  return v === undefined || v === '' ? null : v;
};
const isFormula = c => !!(c.value && typeof c.value === 'object' && (c.value.formula || c.value.sharedFormula));
const formulaText = c => (c.value && typeof c.value === 'object' && c.value.formula) || '';
const isoDate = v => (v instanceof Date ? v.toISOString().slice(0, 10) : null);
const styleOf = c => JSON.parse(JSON.stringify(c.style || {}));

async function importWorkbook(file) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.getWorksheet('STOCK');
  if (!ws) throw new Error('no STOCK sheet in ' + file);
  const header = ws.getRow(1).values.slice(1, 19).map(v => String(v || '').trim());
  if (header.join('|') !== HEADER.join('|')) throw new Error(`STOCK header is not the expected layout: ${header.join(' | ')}`);

  const l = { version: 1, importedFrom: path.basename(file), importedAt: new Date().toISOString(), seq: 0, blocks: [], pending: [], releases: [], layout: {} };
  const rowStyle = r => Array.from({ length: 19 }, (_, i) => styleOf(ws.getRow(r).getCell(i + 1)));
  l.layout.widths = Array.from({ length: 19 }, (_, i) => ws.getColumn(i + 1).width || 9);
  l.layout.header = rowStyle(1);

  const report = { blocks: 0, lines: 0, skippedEmpty: 0, trailing: 0, noBalance: 0 };
  let cur = null, last = null, totalRow = null;
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const v = n => cellValue(row.getCell(n));
    const L = v(12), H = v(8);
    if (H === 'STOCK' && /SUBTOTAL/i.test(formulaText(row.getCell(9)))) { totalRow = r; break; }

    if (L === 'ARRVL') {
      if (cur && !cur.balance) { cur.noBalance = true; report.noBalance++; }
      cur = {
        id: nextId(l, 'b'), vessel: v(1), discharged: isoDate(v(2)) || v(2), bl: v(3), productCode: v(4), product: v(5),
        cd: v(6), cdNr: v(7), capacity: v(8),
        arrival: { qtty: v(9), gross: v(10), netto: v(11), m: v(13), n: isFormula(row.getCell(14)) ? null : v(14), o: isFormula(row.getCell(15)) ? null : v(15), extra: [v(16), v(17), v(18), v(19)] },
        balanceMode: 'remaining', balance: null, lines: [], trailing: [],
        style: { arrival: rowStyle(r) },
      };
      l.blocks.push(cur); last = cur; report.blocks++;
      continue;
    }

    const balanceFormula = [9, 10, 11].map(n => formulaText(row.getCell(n))).find(f => /SUM\(/i.test(f));
    if (cur && (balanceFormula || L === 'STOCK')) {
      if (balanceFormula && /^\s*SUM\(/i.test(balanceFormula)) cur.balanceMode = 'sum';
      cur.balance = { active: L === 'STOCK', place: v(13), note: v(14), extra: [v(15), v(16), v(17), v(18), v(19)], cached: { qtty: v(9), gross: v(10), netto: v(11) } };
      cur.style.balance = rowStyle(r);
      cur = null;
      continue;
    }

    const content = [12, 13, 14, 15, 16, 17, 18, 19].some(n => v(n) !== null) || [9, 10, 11].some(n => !isFormula(row.getCell(n)) && v(n) !== null);
    if (!content) { report.skippedEmpty++; continue; }
    const line = {
      id: nextId(l, 'l'), date: isoDate(L), dateText: L instanceof Date ? null : L,
      qtty: v(9), gross: v(10), netto: v(11),
      plate: v(13), customer: v(14), contract: v(15), consignment: v(16), whs: v(17), tipas: v(18), note: v(19),
      source: 'excel',
    };
    if (cur) {
      cur.lines.push(line);
      if (!cur.style.line) cur.style.line = rowStyle(r);
      report.lines++;
    } else if (last) {
      last.trailing.push(line); report.trailing++;
    }
  }
  if (cur && !cur.balance) { cur.noBalance = true; report.noBalance++; }
  if (totalRow) l.layout.total = rowStyle(totalRow);

  const s4 = wb.getWorksheet('Sheet4');
  if (s4) {
    for (let r = 2; r <= 10; r++) {
      const row = s4.getRow(r);
      const buyer = cellValue(row.getCell(1)), release = cellValue(row.getCell(2));
      if (!buyer || !release) continue;
      l.releases.push({ buyer, release: String(release), product: cellValue(row.getCell(3)), vessel: cellValue(row.getCell(4)), quantityKg: num(cellValue(row.getCell(5))), cached: { bb: cellValue(row.getCell(6)), gross: cellValue(row.getCell(7)), netto: cellValue(row.getCell(8)) } });
    }
  }
  return { ledger: l, report };
}

// ── A Done truck → its line ─────────────────────────────────────────────────────────────────────

const activeBlocks = l => l.blocks.filter(b => b.balance && b.balance.active);

function productMatches(block, names) {
  const { sameCargo } = require('./stockCache');
  const { releaseMatches } = require('./owners');
  return names.filter(Boolean).some(n => sameCargo(n, block.product) || releaseMatches(n, block.product));
}

function packingMatches(block, bulk) {
  return bulk ? isBulk(block.capacity) : !!bagOf(block.capacity);
}

function terminalOf(order) {
  if (order.dispatchSent?.terminal) return order.dispatchSent.terminal;
  try { return require('./terminals').terminalFor({ vessel: order.loadsFrom?.vessel || '', cargo: order.cargo }); } catch { return null; }
}

function candidatesFor(l, order) {
  const parts = String(order.loadsFrom?.releaseKey || '').split('|');
  const names = [order.cargo, parts[3]];
  let hits = activeBlocks(l).filter(b => packingMatches(b, !!order.bulk) && productMatches(b, names));
  // A hand-filed truck only goes to review, and its bulk flag can be wrong (MOP is always bulk
  // here, the order email often does not say so) — offer the product's blocks of any packing.
  const bagInName = /\(\s*\d{3}\s*\)|\d{3}\s*kg/i.test(String(order.cargo || ''));
  if (!hits.length && !order.loadsFrom && !bagInName) hits =activeBlocks(l).filter(b => productMatches(b, names) && !/off-spec|grąžin/i.test(b.capacity));
  const vessel = String(order.loadsFrom?.vessel || '').trim().toUpperCase();
  if (vessel) hits = hits.filter(b => String(b.vessel || '').trim().toUpperCase() === vessel);
  if (hits.length > 1) {
    const term = terminalOf(order);
    const byPlace = hits.filter(b => (term === 'kkt') === /kkt/i.test(String(b.balance.place || '')));
    if (byPlace.length) hits = byPlace;
  }
  return hits;
}

// The report's own spelling of a name already used in it ("Rotogran UAB" → "Rotogran, UAB").
function reportSpelling(l, name) {
  if (!name) return '';
  const { sameCompany } = require('./owners');
  for (let i = l.blocks.length - 1; i >= 0; i--) {
    const hit = [...l.blocks[i].lines].reverse().find(x => x.customer && sameCompany(x.customer, name));
    if (hit) return hit.customer;
  }
  return name;
}

function lastLineWhere(l, pred) {
  for (let i = l.blocks.length - 1; i >= 0; i--) {
    const hit = [...l.blocks[i].lines].reverse().find(pred);
    if (hit) return hit;
  }
  return null;
}

function quantities(block, netKg, bulk) {
  const bag = bagOf(block.capacity);
  if (bulk || !bag) return { qtty: 0, gross: netKg, netto: netKg };
  const qtty = Math.round(netKg / bag.net);
  return { qtty, gross: qtty * bag.gross, netto: qtty * bag.net };
}

function draftLine(l, order) {
  const parts = String(order.loadsFrom?.releaseKey || '').split('|');
  let consignment = '', cmrRelease = '';
  try { const c = require('./cmr').forOrder(order.id)[0]; consignment = c?.number || ''; cmrRelease = (c && require('./cmr').printedRelease(c)) || ''; } catch { /* no register */ }
  const plateKey = String(order.plate || '').replace(/[\s/\\]+/g, '').toLowerCase();
  const samePlate = lastLineWhere(l, x => String(x.plate || '').replace(/[\s/\\]+/g, '').toLowerCase() === plateKey && x.tipas);
  // The release on the truck's CMR wins over the one recorded at filing: six UHB Agro trucks with
  // CMRs on 296792 went into the ledger on 291568, used up (owner, 2026-12-02).
  const release = (/^\d[\d-]{3,}$/.test(cmrRelease) ? cmrRelease : '') || order.loadsFrom?.releaseNo || '';
  return {
    date: todayString(), dateText: null,
    plate: order.plate, customer: reportSpelling(l, parts[1] || ''),
    contract: /^\d+$/.test(release) ? Number(release) : release,
    consignment, whs: DEFAULT_WHS, tipas: samePlate ? samePlate.tipas : '', note: null,
    netKg: num(order.loadedKg || order.weight),
    orderId: order.id, source: 'done',
  };
}

function lineFromDraft(l, block, draft) {
  const { netKg, ...line } = draft;
  const lastWhs = [...block.lines].reverse().find(x => x.whs);
  return { id: nextId(l, 'l'), ...line, whs: lastWhs ? lastWhs.whs : line.whs, ...quantities(block, netKg, isBulk(block.capacity)), addedAt: new Date().toISOString() };
}

function findLine(l, orderId) {
  for (const b of l.blocks) {
    const line = b.lines.find(x => x.orderId === orderId);
    if (line) return { block: b, line };
  }
  return null;
}

// Called on every move into Done. Helm trucks PortSystem filed carry vessel + release; a truck
// filed by hand carries neither, so one whose cargo is in an active Helm block waits for the
// operator on the stock page instead of being guessed onto a block.
function recordDone(order) {
  const l = load();
  if (!l || !order) return null;
  const owner = order.loadsFrom?.owner;
  if (owner && owner !== 'Helm') return null;
  if (findLine(l, order.id)) return null;
  l.pending = l.pending.filter(p => p.orderId !== order.id);

  const draft = draftLine(l, order);
  const hits = candidatesFor(l, order);
  let reason = '';
  if (!owner) {
    if (!hits.length) return null;
    reason = 'filed outside PortSystem — whose cargo it is is not known';
  } else if (!hits.length) reason = `no active Helm block for ${order.cargo} (${order.bulk ? 'bulk' : 'bags'}) on ${order.loadsFrom?.vessel || 'its vessel'}`;
  else if (hits.length > 1) reason = `${hits.length} active blocks fit`;
  else if (!draft.netKg) reason = 'no weight on the order';

  if (reason) {
    l.pending.push({ orderId: order.id, plate: order.plate, cargo: order.cargo, bulk: !!order.bulk, vessel: order.loadsFrom?.vessel || '', reason, candidates: hits.map(b => b.id), draft, at: new Date().toISOString() });
    save(l);
    console.log(`HELM stock: ${order.plate} waits on the stock page — ${reason}`);
    return { pending: true, reason };
  }
  const lines = splitDraft(draft, order).map(d => lineFromDraft(l, hits[0], d));
  hits[0].lines.push(...lines);
  save(l);
  console.log(`HELM stock: ${order.plate} → ${hits[0].vessel} ${hits[0].product} ${hits[0].capacity}: ${lines.map(x => `${x.netto} kg${lines.length > 1 ? ` on ${x.contract}` : ''}`).join(' + ')}`);
  return { block: hits[0].id, line: lines[0].id };
}

// The truck's latest CMR's weight per release (a truck that finishes one release and starts the
// next, owner 2026-11-27), as [{ release, kg }] — empty for a CMR on one release, or none.
function cmrWeights(orderId) {
  try {
    const w = require('./cmr').forOrder(orderId)[0]?.cmr?.weights || [];
    return w.length > 1 && w.every(x => x.release && Number(x.kg) > 0) ? w : [];
  } catch { return []; }
}

// One draft per release on the truck's CMR, the net weight shared in the CMR's proportions
// (gross kg there; equal to net for bulk). The office keeps such a truck as two lines with one
// CMR number (its ledger: GOP664//ET2536, CMR A032006, 20 400 kg on 117106 + 3 600 kg on 115877).
function splitDraft(draft, order) {
  const w = cmrWeights(order.id);
  if (!w.length || !draft.netKg) return [draft];
  const total = w.reduce((s, x) => s + Number(x.kg), 0);
  let given = 0;
  return w.map((x, i) => {
    const netKg = i === w.length - 1 ? draft.netKg - given : Math.round(draft.netKg * Number(x.kg) / total);
    given += netKg;
    return { ...draft, netKg, contract: /^\d+$/.test(x.release) ? Number(x.release) : x.release };
  });
}

// After a CMR is printed for a truck already Done: its lines take the CMR's number and, when the
// CMR splits the weight over releases (or no longer does), are laid out again one per release.
// Lines already matched to a sent CMR batch, or changed by hand, are left as they are.
function followCmr(order) {
  const l = load();
  if (!l || !order) return null;
  const mine = [];
  for (const b of l.blocks) for (const x of b.lines) if (x.orderId === order.id && x.source === 'done') mine.push({ block: b, line: x });
  if (!mine.length) return null;
  const latest = require('./cmr').forOrder(order.id)[0];
  const number = latest?.number || '';
  const onCmr = latest ? String(require('./cmr').printedRelease(latest) || '') : '';
  const cmrRelease = /^\d[\d-]{3,}$/.test(onCmr) ? onCmr : '';
  if (mine.some(m => m.line.cmr || m.line.editedAt)) {
    console.log(`HELM stock: ${order.plate}'s line(s) were sent or edited — not re-laid from CMR ${number}; check them on the stock page`);
    return null;
  }
  const w = cmrWeights(order.id);
  const want = w.length ? w.length : 1;
  const sameLayout = mine.length === want && (!w.length || w.every((x, i) => String(mine[i].line.contract) === String(x.release)));
  if (sameLayout && !w.length) {
    // A CMR on one release: the line takes that release too (it may differ from the filing's).
    for (const m of mine) {
      m.line.consignment = number || m.line.consignment;
      if (cmrRelease) m.line.contract = /^\d+$/.test(cmrRelease) ? Number(cmrRelease) : cmrRelease;
    }
    save(l);
    return { lines: mine.length };
  }
  const { block, line: first } = mine[0];
  const netKg = mine.reduce((s, m) => s + (Number(m.line.netto) || 0), 0);
  const base = { ...first, consignment: number || first.consignment };
  // Back where the first line stood, in the order of the releases.
  const gone = new Set(mine.map(m => m.line));
  const idx = block.lines.slice(0, block.lines.indexOf(first)).filter(x => !gone.has(x)).length;
  for (const m of mine) m.block.lines = m.block.lines.filter(x => x !== m.line);
  const fresh = splitDraft({ netKg, contract: first.contract }, order).map((d, i) => ({
    ...base, id: i === 0 ? first.id : nextId(l, 'l'), contract: w.length ? d.contract : first.contract,
    ...quantities(block, d.netKg, isBulk(block.capacity)),
  }));
  block.lines.splice(idx, 0, ...fresh);
  save(l);
  console.log(`HELM stock: ${order.plate} follows CMR ${number}: ${fresh.map(x => `${x.netto} kg on ${x.contract}`).join(' + ')}`);
  return { lines: fresh.length };
}

// A truck taken back out of Done (re-opened or cancelled): its line(s) go too.
function unrecordDone(orderId) {
  const l = load();
  if (!l) return;
  const before = l.pending.length;
  l.pending = l.pending.filter(p => p.orderId !== orderId);
  let removed = 0;
  for (const b of l.blocks) {
    const n = b.lines.length;
    b.lines = b.lines.filter(x => x.orderId !== orderId);
    removed += n - b.lines.length;
  }
  if (!removed && before === l.pending.length) return;
  save(l);
  console.log(`HELM stock: line(s) for order ${orderId} removed (no longer Done)`);
}

// ── Operator edits (stock page) ─────────────────────────────────────────────────────────────────

function mustLoad() {
  const l = load();
  if (!l) throw new Error('the HELM stock ledger is not imported yet');
  return l;
}
const blockById = (l, id) => {
  const b = l.blocks.find(x => x.id === id);
  if (!b) throw new Error('no such block');
  return b;
};

function assignPending(orderId, blockId, netKg) {
  const l = mustLoad();
  const p = l.pending.find(x => x.orderId === orderId);
  if (!p) throw new Error('no such truck waiting');
  const b = blockById(l, blockId);
  const draft = { ...p.draft, netKg: num(netKg) || p.draft.netKg };
  if (!draft.netKg) throw new Error('enter the net weight');
  b.lines.push(lineFromDraft(l, b, draft));
  l.pending = l.pending.filter(x => x !== p);
  save(l);
}

// A truck filed by hand waits on the stock page (recordDone) with no weight. Its PRK's PDF
// (prkFacts.js) gives the gross — the net too for bulk — and its customs document, which names the
// block (cdNr). The waiting entry takes both; adding the line stays the operator's click (whose
// release it is, the customer and the contract, are not on the PRK). Bagged: the weight is noted,
// not turned into a net (the bag tare is the block's).
function pendingFromPrk(order, facts) {
  const l = load();
  if (!l || !order || !facts) return null;
  const p = l.pending.find(x => x.orderId === order.id);
  if (!p) return null;
  const notes = [];
  if (facts.grossKg && order.bulk && !num(p.draft.netKg)) {
    p.draft.netKg = facts.grossKg;
    notes.push(`${facts.grossKg} kg`);
  }
  // One customs declaration covers every product of a ship (ADAROSE: MAP, DAP and TSP blocks all
  // on 26LTLU900036A764R3), so it narrows the product's own candidates — it never adds blocks.
  const sameCd = b => (facts.customsDocs || []).includes(String(b.cdNr || '').trim());
  const byCd = (facts.customsDocs || []).length
    ? activeBlocks(l).filter(b => p.candidates.includes(b.id) && sameCd(b))
    : [];
  if (byCd.length) {
    p.candidates = byCd.map(b => b.id);
    if (!p.vessel) p.vessel = byCd[0].vessel || '';
    notes.push(`block ${byCd.map(b => `${b.vessel} ${b.product}`).join(' / ')} by its customs document`);
  }
  if (!notes.length) return null;
  p.reason = `filed outside PortSystem — PRK ${order.docs?.PRK?.number || ''} gives ${notes.join(', ')}; check the release and add it`;
  save(l);
  console.log(`HELM stock: ${order.plate} waiting entry — ${notes.join(', ')} (from its PRK)`);
  return p;
}

function dismissPending(orderId) {
  const l = mustLoad();
  l.pending = l.pending.filter(x => x.orderId !== orderId);
  save(l);
}

const LINE_FIELDS = ['date', 'plate', 'customer', 'contract', 'consignment', 'whs', 'tipas', 'note', 'qtty', 'gross', 'netto'];
const NUMERIC = ['qtty', 'gross', 'netto'];

function updateLine(blockId, lineId, fields) {
  const l = mustLoad();
  const b = blockById(l, blockId);
  const line = b.lines.find(x => x.id === lineId);
  if (!line) throw new Error('no such line');
  for (const k of LINE_FIELDS) {
    if (!(k in fields)) continue;
    const v = fields[k];
    if (NUMERIC.includes(k)) line[k] = num(v);
    else if (k === 'date') { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v))) throw new Error('date must be YYYY-MM-DD'); line.date = v; line.dateText = null; line.dateManual = true; }
    else line[k] = String(v ?? '').trim();
  }
  line.editedAt = new Date().toISOString();
  save(l);
}

function deleteLine(blockId, lineId) {
  const l = mustLoad();
  const b = blockById(l, blockId);
  b.lines = b.lines.filter(x => x.id !== lineId);
  save(l);
}

// A new arrival (vessel / B/L / product / packing) — the ARRVL row of a new block.
function addBlock(f) {
  const l = mustLoad();
  for (const k of ['vessel', 'discharged', 'product', 'capacity']) if (!String(f[k] || '').trim()) throw new Error(`${k} is required`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.discharged)) throw new Error('discharged must be YYYY-MM-DD');
  const t = s => String(s ?? '').trim();
  const block = {
    id: nextId(l, 'b'), vessel: t(f.vessel).toUpperCase(), discharged: f.discharged, bl: t(f.bl), productCode: /^\d+$/.test(t(f.productCode)) ? Number(t(f.productCode)) : t(f.productCode),
    product: t(f.product), cd: t(f.cd), cdNr: t(f.cdNr), capacity: t(f.capacity),
    arrival: { qtty: num(f.qtty), gross: num(f.gross), netto: num(f.netto), m: f.m === '' || f.m == null ? null : num(f.m), n: null, o: null, extra: [] },
    balanceMode: 'remaining', balance: { active: true, place: t(f.place), note: null, extra: [] }, lines: [], trailing: [], style: {},
    addedAt: new Date().toISOString(),
  };
  const bag = bagOf(block.capacity);
  if (bag && block.arrival.qtty && !block.arrival.netto) { block.arrival.netto = block.arrival.qtty * bag.net; block.arrival.gross = block.arrival.qtty * bag.gross; }
  l.blocks.push(block);
  save(l);
  return block.id;
}

function updateBlock(blockId, { active, place, note }) {
  const l = mustLoad();
  const b = blockById(l, blockId);
  if (!b.balance) b.balance = { active: false, place: null, note: null, extra: [] };
  if (active !== undefined) b.balance.active = !!active;
  if (place !== undefined) b.balance.place = String(place).trim();
  if (note !== undefined) b.balance.note = String(note).trim() || null;
  save(l);
}

// What the stock page shows: every block's totals, lines only for active blocks.
function summary() {
  const l = load();
  if (!l) return { imported: false };
  const view = b => ({
    id: b.id, vessel: b.vessel, discharged: b.discharged, bl: b.bl, product: b.product, capacity: b.capacity,
    active: !!(b.balance && b.balance.active), place: b.balance?.place || '', note: b.balance?.note || '',
    arrival: b.arrival, balance: balanceOf(b), lineCount: b.lines.length,
  });
  return {
    imported: true, importedFrom: l.importedFrom, importedAt: l.importedAt,
    active: activeBlocks(l).map(b => ({ ...view(b), lines: b.lines })),
    closed: l.blocks.filter(b => !(b.balance && b.balance.active)).map(view),
    pending: l.pending,
    releases: releaseBalances(l),
  };
}

function blockLines(blockId) {
  return blockById(mustLoad(), blockId).lines;
}

// Sheet4: per release, what was handed over and what is left by documents (all STOCK lines whose
// Contract No. is the release). Releases from Helm's emails (releaseBook) join the imported ones.
function releaseBalances(l) {
  const list = l.releases.map(r => ({ ...r }));
  try {
    const book = require('./releaseBook').list().filter(b => /helm/i.test(b.seller || ''));
    for (const b of book) if (!list.some(r => r.release === String(b.nr))) list.push({ buyer: b.buyer, release: String(b.nr), product: b.product, vessel: b.vessel || '', quantityKg: num(b.quantityKg), fromBook: true });
  } catch { /* no release book */ }
  return list.map(r => {
    let netto = 0, bagged = false, bagNet = 600, bagGross = 601;
    for (const b of l.blocks) for (const x of b.lines) {
      if (String(x.contract ?? '').trim() !== r.release) continue;
      netto += num(x.netto);
      const bag = bagOf(b.capacity);
      if (bag) { bagged = true; bagNet = bag.net; bagGross = bag.gross; }
    }
    const left = r.quantityKg - netto;
    const bulk = !bagged && /bulk/i.test(String(r.cached?.bb ?? 'bulk'));
    const bb = bulk ? 'bulk' : Math.round(left / bagNet);
    return { ...r, takenKg: netto, leftNetto: left, leftBB: bb, leftGross: bulk ? left : bb * bagGross };
  });
}

module.exports = {
  HEADER, LEDGER_PATH, load, save, importWorkbook, recordDone, unrecordDone, followCmr, assignPending, dismissPending, pendingFromPrk,
  updateLine, deleteLine, addBlock, updateBlock, summary, blockLines, balanceOf, bagOf, isBulk, releaseBalances,
};

if (require.main === module) {
  const [cmd, file, flag] = process.argv.slice(2);
  if (cmd !== 'import' || !file) { console.log('usage: node src/core/helmStock.js import "<workbook.xlsx>" [--replace]'); process.exit(1); }
  if (load() && flag !== '--replace') { console.error(`${LEDGER_PATH} already exists — PortSystem owns the ledger now. Add --replace to overwrite it.`); process.exit(1); }
  importWorkbook(file).then(({ ledger, report }) => { save(ledger); console.log('Imported:', report, `releases ${ledger.releases.length}`); })
    .catch(err => { console.error(err.message); process.exit(1); });
}
