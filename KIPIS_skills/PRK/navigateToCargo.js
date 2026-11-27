const XLSX = require('xlsx');

const { filePathFor } = require('../../src/core/dateManager');
const { readBackIssues } = require('./checkPrk');
const INSTRUCTIONS_PATH = 'C:\\PortSystem\\Instructions\\Instructions.xlsx';

const PAYER_CODE = 'LT242134730';
const PAYER_NAME = 'UAB "BPA"';

// Safety default: fill the PRK form but do NOT save it. Set KIPIS_DRY_RUN=false to press Saugoti
// (save the draft). Pateikti is never pressed either way (RULES.md Rule 1).
const DRY_RUN = process.env.KIPIS_DRY_RUN !== 'false';

// date: the order's own day — a truck for tomorrow has its row in tomorrow's file. Default today.
function readExcel(date) {
  const workbook = XLSX.readFile(filePathFor(date));
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  return XLSX.utils.sheet_to_json(sheet);
}

function readInstructions() {
  const wb = XLSX.readFile(INSTRUCTIONS_PATH);
  const sheet = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(sheet);
}

function normalizePlate(str) {
  return str.replace(/[\s/\\]+/g, '').toLowerCase();
}

function normalizeCargo(str) {
  return str.replace(/[^a-z0-9]/gi, '').toLowerCase();
}

function cargoMatches(instructionsCargo, ordersCargo) {
  const normOrders = normalizeCargo(ordersCargo);
  const tokens = instructionsCargo.split(/\s+/).map(normalizeCargo).filter(t => t.length > 2);
  return tokens.length > 0 && tokens.every(t => normOrders.includes(t));
}

// A6: the plate must match exactly (`.includes()` let a short plate match a longer one). When the
// Excel holds several rows for that plate (a same-day second trip), the order being filed picks
// its own row by cargo and received time; still more than one → stop, never file the first.
function findRowByPlate(inputPlate, order = null) {
  const data = readExcel((String(order?.id || '').match(/^(\d{4}-\d{2}-\d{2})-/) || [])[1]);
  const needle = normalizePlate(inputPlate);
  let rows = data.filter(r => normalizePlate(String(r['Plate'] || r['plate'] || '')) === needle);
  if (!rows.length) throw new Error(`Plate "${inputPlate}" not found in orders Excel`);
  // Identical rows are one truck written twice, not two trips (2026-11-24, KTU519//FD377).
  rows = rows.filter((r, i) => rows.findIndex(x => JSON.stringify(x) === JSON.stringify(r)) === i);
  if (rows.length > 1 && order) {
    const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
    const received = order.email?.received || order.received || '';
    const byCargo = rows.filter(r => same(r['Cargo'] || r['cargo'], order.cargo));
    if (byCargo.length) rows = byCargo;
    const byReceived = received ? rows.filter(r => same(r['Received'], received)) : [];
    if (byReceived.length) rows = byReceived;
  }
  if (rows.length > 1) throw new Error(`Plate "${inputPlate}" is on ${rows.length} rows of the orders Excel (a second trip?) — cannot tell which one to file; check the orders`);
  return rows[0];
}

// Bagged (non-BULK) cargo. The first three lines are the owner's wording of 2026-11-12, kept
// letter for letter; the BB rows of Instructions.xlsx carry the same text.
const DEFAULT_INSTRUCTIONS =
  'KRAUTI MAIŠUS TIK SU ŠVARIA BEI SVEIKA PAKUOTE, KRAUNASI v.n.t, BIG BAGAI!\n' +
  'MAIŠUS REIKIA GERAI NUVALYTI!\n' +
  'GRŪDOVEŽIUI akte nurodyti kiek maišų pakrauta aukštuose.\n' +
  'ISITIKINTIS, KAD PRIEKABOJE NERA PASALINIU ELEMENTU, KURIE GALI PAZEISTI KROVINI.';

function isBulkRow(row) {
  return row['Bulk'] === '1' || row['Bulk'] === 1 || row['bulk'] === '1' || row['bulk'] === 1;
}

// The owner's bagged-cargo line (2026-11-12), one sentence per entry; "v.n.t" becomes the bag count.
const BAG_LINES = [
  'KRAUTI MAIŠUS TIK SU ŠVARIA BEI SVEIKA PAKUOTE, KRAUNASI v.n.t, BIG BAGAI!',
  'MAIŠUS REIKIA GERAI NUVALYTI!',
  'GRŪDOVEŽIUI akte nurodyti kiek maišų pakrauta aukštuose.',
];

// Compare text without case, diacritics, spacing or a trailing mark, so "ISITIKINTIS" and
// "ĮSITIKINTI", or a line typed with two spaces, count as the same line.
function lineKey(s) {
  return String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}
// The first BAG_LINE with any count ("v.n.t", "37", "37 vnt") in place of v.n.t.
const BAG_LINE_RE = /KRAUTI\s+MAI[SŠ]US\s+TIK\s+SU\s+[SŠ]VARIA\s+BEI\s+SVEIKA\s+PAKUOTE,?\s*KRAUNASI\s+[^,!]*?,?\s*BIG\s*BAGAI!?/i;

// Bagged cargo: the owner's line (with the bag count) first, then every other line of the
// Instructions.xlsx text and of what the field already held, each line once.
function composeBagInstructions(texts, bags) {
  const count = bags > 0 ? String(bags) : 'v.n.t';
  const first = BAG_LINES.map(l => l.replace('v.n.t', count));
  const seen = new Set(BAG_LINES.map(lineKey));
  const out = [...first];
  for (const text of texts) {
    // A line may hold several sentences; take out the owner's ones wherever they sit.
    for (let line of String(text || '').split(/\r?\n/)) {
      line = line.replace(BAG_LINE_RE, '');
      for (const l of BAG_LINES.slice(1)) {
        const re = new RegExp(l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'), 'i');
        line = line.replace(re, '');
      }
      line = line.trim();
      if (!line) continue;
      const key = lineKey(line);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(line);
    }
  }
  return out.join('\n');
}

// `existing` is what KIPIS already shows in the field (kept and merged, never overwritten).
function getInstructions(row, bags = 0, existing = '') {
  const base = getBaseInstructions(row);
  if (isBulkRow(row)) return mergeLines([existing, base]);
  return composeBagInstructions([base, existing], bags);
}

// Lines of several texts, each once, in order (BULK: no bag line is added).
function mergeLines(texts) {
  const seen = new Set();
  const out = [];
  for (const t of texts) for (const raw of String(t || '').split(/\r?\n/)) {
    const line = raw.trim();
    const key = lineKey(line);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(line);
  }
  return out.join('\n');
}

function getBaseInstructions(row) {
  const cargo = row['Cargo'] || row['cargo'];
  if (!cargo) throw new Error('Field "Cargo" not found in row');
  console.log('Cargo from orders:', cargo);

  // Several rows can name the same cargo (GMOP is there as Bulk and as BB): take the row whose
  // Cargo Type fits this truck, else a row with no type; the first match let bagged GMOP pick up the
  // Bulk row's blank text.
  const bulk = isBulkRow(row);
  const typeOf = r => String(r['Cargo Type'] || '').trim().toLowerCase();
  const fits = r => (bulk ? typeOf(r) === 'bulk' : typeOf(r) !== '' && typeOf(r) !== 'bulk');
  const matching = readInstructions().filter(r => cargoMatches(r['Cargo'] || '', cargo));
  const match = matching.find(fits) || matching.find(r => !typeOf(r));
  if (match) {
    console.log('Instructions found for cargo:', cargo);
    return match['Instructions'] || '';
  }

  if (bulk) {
    console.log('BULK cargo — leaving instructions blank');
    return '';
  }

  console.log('Using default instructions for cargo:', cargo);
  return DEFAULT_INSTRUCTIONS;
}

// Bag size from the order's cargo text: "(500)", "(600)", "po 600 kg". With no size written, the
// product's usual bag: urea (Karbamidas) is packed in 500 kg bags (owner, 2026-11-12 — "karbamido"
// on MML743 was counted as 600 kg bags); anything else 600 kg. The dashboard's truck window has the
// same rule (bagKgOf in public/index.html).
const DEFAULT_BAG_KG = 600;
const PRODUCT_BAG_KG = [{ re: /karbamid|\burea\b/i, kg: 500 }];
function getBagKg(cargo) {
  const text = String(cargo || '');
  const m = text.match(/\((\d{3,4})\)/) || text.match(/(\d{3,4})\s*kg\b/i);
  const kg = m ? Number(m[1]) : 0;
  if (kg >= 300 && kg <= 1500) return kg;
  return (PRODUCT_BAG_KG.find(p => p.re.test(text)) || {}).kg || DEFAULT_BAG_KG;
}

function getWeight(row) {
  const weight = row['Weight'] || row['weight'];
  if (!weight) throw new Error('Field "Weight" not found in row');
  console.log('Weight from Excel:', weight);
  return Number(weight);
}

function getPlates(row) {
  const plate = row['Plate'] || row['plate'];
  if (!plate) throw new Error('Field "Plate" not found in row');
  console.log('Plate from Excel:', plate);
  return [kipisPlate(plate)];
}

// Plates go into KIPIS the way KIPIS and people write them: tractor/trailer with ONE slash
// ("KPB950/GV865"). Typed as "KPB950//GV865" (the orders' form), a person searching KIPIS for the
// truck did not find its draft (KPB950, 2026-11-10).
function kipisPlate(plate) {
  return String(plate).trim().replace(/\s*[\/\\]+\s*/g, '/');
}

// The two storage places in our terminals. A lot row whose "Krauti/pakrauta į" names one of these
// is cargo still in storage — loadable. Rows loading to Autotransportas / Vagonai are other trucks'
// and wagons' loads (operator rule, 2026-11-09; replaces the old IMP-last-document rule — these
// lots carry PTA/PRK last documents and no IMP at all).
const OUR_STORAGE = [
  /ro-ro ir generalinių krovinių terminalo sandėlis/i,
  /konteinerių terminalo sandėlis/i,
];
const isOurStorage = dest => /saugojimo vieta/i.test(dest) && OUR_STORAGE.some(re => re.test(dest));
const squash = s => String(s || '').replace(/\s+/g, ' ').trim();
const plateKey = s => String(s || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const SEARCH_LIMIT = 500;

const SENDER_COUNTRY = 'Lietuva';

// Picks `country` in a KIPIS country <select> only when nothing is chosen ("--") — never over a
// value KIPIS took from the lot. Returns the country filled, or '' when left alone.
async function fillCountryIfEmpty(page, select, country, what) {
  if (!country || !await select.count()) return '';
  const current = await select.evaluate(s => (s.selectedOptions[0]?.textContent || '').trim());
  if (current && current !== '--') return '';
  const value = await select.evaluate((s, name) => {
    const n = name.toLowerCase();
    const o = [...s.options].find(x => x.textContent.trim().toLowerCase() === n)
           || [...s.options].find(x => x.textContent.toLowerCase().includes(n));
    return o ? o.value : null;
  }, country);
  if (!value) throw new Error(`Country "${country}" is not in KIPIS's country list (${what})`);
  console.log(`Filling ${what}: ${country}...`);
  await select.selectOption(value);
  await page.waitForLoadState('networkidle');
  return country;
}

// KIPIS document numbers start with their date: "261110-001994-VZT" = 2026-11-10. Recent = today
// or the two days before (a PRK pre-made the day before the truck comes — ROADMAP D4).
const RECENT_DAYS = 2;
function isRecentDoc(lastDoc) {
  const m = String(lastDoc || '').match(/\b(\d{2})(\d{2})(\d{2})-\d{6}-[A-Z]{2,4}\b/);
  if (!m) return false;
  const docDay = new Date(2000 + Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const today  = new Date(); today.setHours(0, 0, 0, 0);
  const ageDays = (today - docDay) / 86400000;
  return ageDays >= 0 && ageDays <= RECENT_DAYS;
}

// Rule 6 (operator, 2026-11-11): a document dated before the order's own day that shows the truck
// already loaded — a VZT/KDA, or a PRK that is Atliktas / Užbaigtas / Anuliuotas — is the truck's
// earlier trip, not this order. `orderDay` is YYYY-MM-DD; without it nothing counts as earlier.
function earlierTripDoc(lastDoc, orderDay) {
  const m = String(lastDoc || '').match(/\b(\d{2})(\d{2})(\d{2})-\d{6}-([A-Z]{2,4})\b/);
  if (!m || !orderDay) return false;
  if (`20${m[1]}-${m[2]}-${m[3]}` >= orderDay) return false;
  const status = (String(lastDoc).match(/\(([^)]+)\)/) || [null, ''])[1].trim();
  return /^(VZT|KDA)$/.test(m[4]) || /^(atliktas|u[žz]baigtas|anuliuotas)/i.test(status);
}

function parseKg(raw) {
  const part = raw.includes('/') ? raw.split('/').pop() : raw;
  const digits = part.replace(/[^\d]/g, '');
  return digits ? parseInt(digits, 10) : 0;
}

// Filters Kroviniai by a cargo keyword and reads every row. Results use rowspan grouping: a lot's
// first row has all columns, its sub-rows drop the leading rowspan'd ones (lot number, name, …), so
// cells are shifted left by `offset` and sub-rows inherit the lot from the row above.
async function searchLots(page, keyword) {
  await page.locator('[id$=":fAtgabenimoDokumentas"]').fill('');
  await page.locator('[id$=":fPavadinimas"]').fill(keyword);
  // The default "Maks. įrašų skaičius" (50) can cut lots off a broad keyword search.
  await page.locator('[id$=":limit"]').fill(String(SEARCH_LIMIT));
  await page.locator('input[type="submit"][value="Filtruoti/Atnaujinti"]').click();
  await page.waitForLoadState('networkidle');

  const cargoTable = page.locator('table').filter({ has: page.locator('th', { hasText: 'Siuntos numeris' }) }).last();
  if (!(await cargoTable.count())) return { rows: [], tableRows: null };

  // Body <td>s align with the LEAF header row, not the group row above it.
  const headers = (await cargoTable.locator('thead tr').last().locator('th').allTextContents()).map(h => squash(h).toLowerCase());
  const idx = test => headers.findIndex(test);
  const col = {
    lot:       idx(h => h.startsWith('siuntos numeris')),
    name:      idx(h => h === 'pavadinimas'),
    transport: idx(h => h === 'transportas'),
    weight:    idx(h => h.includes('svoris bruto, kg') && !h.includes('pradinis')),
    lastDoc:   idx(h => h.includes('paskutinis dokumentas')),
    dest:      idx(h => h.includes('krauti/pakrauta')),
  };
  const missing = Object.entries(col).filter(([, i]) => i === -1).map(([k]) => k);
  if (missing.length) throw new Error(`Kroviniai table: column(s) not found: ${missing.join(', ')}`);

  const tableRows = cargoTable.locator('xpath=./tbody/tr');
  // One browser call for the whole table: reading it row by row took minutes on a broad keyword
  // ("YARA" — every Yara product on every vessel, with all their truck sub-rows; seen live
  // 2026-11-09).
  const allCells = await tableRows.evaluateAll(trs =>
    trs.map(tr => [...tr.children].filter(c => c.tagName === 'TD').map(td => td.textContent)));
  const rows = [];
  let lot = '', name = '', lotCount = 0;
  for (let i = 0; i < allCells.length; i++) {
    const cells  = allCells[i];
    const offset = headers.length - cells.length;
    if (offset < 0 || cells.length < 2) continue;
    const cellAt = leafIdx => {
      const k = leafIdx - offset;
      return k >= 0 && k < cells.length ? squash(cells[k]) : '';
    };
    if (offset === 0) { lot = cellAt(col.lot); name = cellAt(col.name); lotCount++; }
    if (!lot) continue;
    rows.push({
      i, lot, name,
      transport: cellAt(col.transport),
      weightKg:  parseKg(cellAt(col.weight)),
      lastDoc:   cellAt(col.lastDoc),
      dest:      cellAt(col.dest),
    });
  }
  // KIPIS stops at "Maks. įrašų skaičius" lots: at the cap, some lots are simply not shown.
  return { rows, tableRows, lotCount, truncated: lotCount >= SEARCH_LIMIT };
}

// Everything a filing needs that does not need KIPIS: the order's Excel row, the weights, the
// one-truck cap and whose cargo on which vessel. Runs before KIPIS is opened (S71), so a data
// problem never takes the operator's window. Returns { blocked } or the values the filing uses.
// The order record and the Excel row are separate copies; a filing types what the Excel row says,
// so that row is what is checked here (S71: two orders passed the order's check, then failed in
// KIPIS with "Field Weight not found in row").
async function prepareFiling(plate, order = null) {
  const row = findRowByPlate(plate, order);
  console.log('Matched Excel row for plate:', row['Plate']);
  const cargoName = row['Cargo'] || row['cargo'] || '';
  const missing = [!cargoName && 'cargo', !(Number(row['Weight'] || row['weight']) > 0) && 'weight'].filter(Boolean);
  if (missing.length) {
    const blocked = `the orders Excel row for ${plate} has no ${missing.join(' or ')} — enter it in the truck's window`;
    console.warn(`Not filing: ${blocked}`);
    return { blocked };
  }

  const weight     = getWeight(row);
  const bagKg      = getBagKg(cargoName);
  const packaging  = isBulkRow(row) ? 'bulk' : 'bagged';
  // BULK has no bags: Vietų skaičius stays empty and nothing is added to the gross (owner,
  // 2026-11-12 — a bulk PRK came out with Vietų skaičius 45).
  const bags       = packaging === 'bulk' ? 0 : Math.round(weight / bagKg);
  // Gross weight: what the operator entered on the dashboard goes into the PRK as written
  // (operator, 2026-11-10 — it was recomputed and the entered figure ignored); only when the
  // field is empty is it weight + 1 kg per bag.
  const enteredGross = Number(String(row['Gross Weight'] ?? '').replace(/[\s,]/g, '')) || 0;
  const total      = enteredGross || weight + bags;
  console.log(`Weight: ${weight}, bag size: ${bagKg} kg, Bags: ${bags}, Total bruto: ${total}${enteredGross ? ' (entered on the dashboard)' : ''}, packaging: ${packaging}`);
  // S66 (owner, 2026-11-20): one truck never carries more than MAX_TRUCK_KG net. EZV710//DJ700 was
  // filed at 75 600 kg (one važtaraštis attached three times, summed).
  const { MAX_TRUCK_KG } = require('../../src/core/emailExtract');
  if (weight > MAX_TRUCK_KG) {
    const blocked = `weight ${weight} kg is more than one truck carries (${MAX_TRUCK_KG} kg) — check the važtaraščiai and correct the weight in the truck's window`;
    console.warn(`Not filing: ${blocked}`);
    return { blocked };
  }

  // ── Whose cargo, on which vessel (owners.js) ─────────────────────────────────
  // The order's company → its Helm/Yara release (seller + vessel), or a self-loader's own lots.
  // Never "every vessel that has this cargo": that loaded one owner's trucks from another's lot.
  const owners   = require('../../src/core/owners');
  const registry = require('../../src/core/lotRegistry');
  const { deriveCompany } = require('../../src/core/senderCompanies');
  const company = deriveCompany(row['Sender'] || '');
  const { pendingReleaseKg } = require('../../src/core/orderStore');
  const source  = await owners.resolveOrder({ company, cargo: cargoName, grossKg: total }, registry.ownLotsOf, pendingReleaseKg);
  if (source.stop) {
    const blocked = `order source — ${source.stop}`;
    console.warn(`Not filing: ${blocked}`);
    return { blocked, needsLotOwners: true };
  }
  console.log(`Loads from: ${source.note}`);
  return { row, cargoName, weight, bagKg, packaging, bags, enteredGross, total, company, source };
}

async function navigateToCargo(page, data = {}) {
  const t0 = data.t0 || Date.now();
  const lap = what => console.log(`  [timing] ${what}: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  const prep = data.plate ? (data.prepared || await prepareFiling(data.plate, data.order)) : null;
  if (prep?.blocked) return { submitted: false, check: null, fieldCheck: null, blocked: prep.blocked, needsLotOwners: !!prep.needsLotOwners };
  await page.waitForLoadState('networkidle');

  console.log('Clicking Sekimas...');
  // Exact text: a "Sekimas / Siuntos duomenys" label on some pages also matches a loose
  // text=Sekimas (strict-mode error, seen live 2026-11-10).
  await page.getByText('Sekimas', { exact: true }).first().click();
  await page.waitForLoadState('networkidle');

  console.log('Clicking Kroviniai...');
  await page.locator('text="Kroviniai"').click();
  await page.waitForLoadState('networkidle');

  lap('Kroviniai open');

  // Manual/dev mode (no plate): just land on Kroviniai and pause for inspection.
  if (!data.plate) {
    await page.pause();
    return { submitted: false };
  }

  let submitted  = false;
  let check      = null;
  let fieldCheck = null;
  let blocked    = null;
  let saved      = null;
  let loadsFrom  = null;
  let packagingWarning = null;
  let saveClicked = false;
  try {
    const { row, cargoName, weight, bagKg, packaging, bags, enteredGross, total, company, source } = prep;
    const owners   = require('../../src/core/owners');
    const registry = require('../../src/core/lotRegistry');
    const vesselNames = source.vessels;

    // ── Find the lots of this cargo on every stock vessel ───────────────────────
    // KIPIS's Pavadinimas filter only matches short text, and its vessel filters did not find
    // the vessel (2026-11-09) — so search by a cargo keyword and read the vessel from the
    // Transportas column ("Laivas ULSAN 1078092, …").
    const { cargoKeywords, sameCargo } = require('../../src/core/stockCache');
    const vesselRes = vesselNames.map(v => ({ vessel: v, re: new RegExp(`\\b${escapeRe(v)}\\b`, 'i') }));
    const vesselOf  = transport => (vesselRes.find(v => v.re.test(transport)) || {}).vessel || '';
    const vesselList = vesselNames.join(', ');
    let rows = [], cargoRows = [], tableRows = null;
    const tried = [], truncatedWords = [];
    for (const keyword of cargoKeywords(cargoName)) {
      tried.push(keyword);
      console.log(`Searching Kroviniai: Pavadinimas = "${keyword}"`);
      const found = await searchLots(page, keyword);
      if (found.truncated) {
        // Some lots are not shown — never choose from that list; try the next word.
        console.log(`  "${keyword}" hit KIPIS's ${SEARCH_LIMIT}-lot limit — too broad, trying the next word`);
        truncatedWords.push(keyword);
        continue;
      }
      cargoRows = found.rows.filter(r => sameCargo(cargoName, r.name));
      rows = cargoRows
        .map(r => ({ ...r, vessel: vesselOf(r.transport) }))
        .filter(r => r.vessel);
      console.log(`  ${found.lotCount} lot(s), ${found.rows.length} row(s); ${rows.length} for ${vesselList} / this cargo`);
      if (rows.length) { tableRows = found.tableRows; break; }
    }
    lap('lots searched');
    // ── RULES.md Rule 6: is this truck already filed? ───────────────────────────
    // A sub-row loading to "Autotransportas <plate>" (KIPIS writes "MLL371/RZ817") whose last
    // document is recent — of ANY type: once the PRK is submitted and loaded it becomes a VZT or
    // KDA (LNF355//NR385 had "261110-001994-VZT (Patvirtintas)", filed by hand, seen 2026-11-10;
    // the old PRK-only check missed it). Older documents are the same truck's earlier trips.
    // Checked across every vessel of this cargo: a hand-filed load may be on another lot.
    // Not the truck's earlier trip: a finished document from before this order's day (see
    // earlierTripDoc). The order id starts with its day.
    const orderDay = (String(data.order?.id || '').match(/^(\d{4}-\d{2}-\d{2})-/) || [])[1];
    const existing = cargoRows.find(r => /autotransportas/i.test(r.dest) && plateKey(r.dest).includes(plateKey(data.plate)) && isRecentDoc(r.lastDoc) && !earlierTripDoc(r.lastDoc, orderDay));
    if (existing) {
      console.log(`PRK already exists for ${data.plate}: ${existing.lastDoc} (lot ${existing.lot}) — not filing another`);
      return { submitted: false, existingPrk: existing.lastDoc, lot: existing.lot };
    }
    if (!rows.length) {
      const cut = truncatedWords.length ? ` — too broad, over ${SEARCH_LIMIT} lots: ${truncatedWords.join(', ')}` : '';
      throw new Error(`No lot of "${cargoName}" on ${vesselList} found in KIPIS (searched Pavadinimas: ${tried.join(', ')}${cut})`);
    }

    // ── Pick the lot: the owner's, by loading order / already loading / oldest ───
    const loadingRows = lot => rows.filter(r => r.lot === lot && /autotransportas|vagonai/i.test(r.dest)).length;
    const candidates = rows
      .filter(r => isOurStorage(r.dest))
      .map(r => ({ i: r.i, lot: r.lot, vessel: r.vessel, name: r.name, place: r.dest, weightKg: r.weightKg, trucksLoading: loadingRows(r.lot) }));
    for (const c of candidates) console.log(`  lot ${c.lot} ${c.vessel} "${c.name}" — ${c.weightKg} kg in storage, ${c.trucksLoading} truck/wagon load(s) on it`);

    // Every lot seen goes on the Lots page, so the operator can confirm owners before they block.
    registry.recordSeen(candidates.map(({ i, place, ...c }) => c));
    const choice = registry.chooseLot(candidates, source.owner, total);
    if (choice.stop) {
      blocked = `lot choice — ${choice.stop}`;
      console.warn(`Not filing: ${blocked}`);
      return { submitted: false, check, fieldCheck, blocked, needsLotOwners: !!choice.needsOwners };
    }
    console.log(`Lot chosen: ${choice.note}`);
    // Recorded on the order once saved: later orders subtract it from the release (A7).
    loadsFrom = {
      owner: source.owner, source: source.source, vessel: choice.pick.vessel, lot: choice.pick.lot, grossKg: total,
      releaseKey: (source.releases || []).find(r => r.vessel === choice.pick.vessel)?.key || null,
      // The release number, so our own release book can count what is left (releaseBook.usedKg).
      releaseNo: (source.releases || []).find(r => r.vessel === choice.pick.vessel)?.no || null,
    };

    const checkbox = tableRows.nth(choice.pick.i).locator('input[type="checkbox"]');
    await checkbox.first().scrollIntoViewIfNeeded();
    await checkbox.first().click();
    console.log(`Checkbox ticked: lot ${choice.pick.lot} (${choice.pick.vessel}), storage row with ${choice.pick.weightKg} kg`);

    console.log('Clicking Krauti button to open popup...');
    await page.locator('input[type="button"][value="Krauti"]').click();

    console.log('Waiting for popup...');
    const popupKrauti = page.locator('input[type="submit"][value="Krauti"]');
    await popupKrauti.waitFor({ state: 'visible', timeout: 10000 });

    console.log('Selecting Klaipedos konteineriu terminalas in second dropdown...');
    const dialog = page.locator('#krova_tag_krauti');
    const selects = dialog.locator('select');

    // Second dropdown — pick the terminal
    await selects.nth(1).selectOption({ label: 'Klaipėdos konteinerių terminalas, UAB' });
    console.log('Terminal selected');

    await popupKrauti.click();
    console.log('Krauti clicked in popup');

    console.log('Waiting for Prašymas krovai form...');
    await page.waitForLoadState('networkidle');

    lap('PRK form open');
    const plates = getPlates(row);

    // Originalaus dokumento numeris is left empty (operator, 2026-11-09 — it used to carry the
    // plates). Still waited on: its appearance is how we know the PRK form has loaded.
    const originalDoc = page.getByRole('textbox', { name: /originalaus dokumento numeris/i });
    await originalDoc.waitFor({ state: 'visible', timeout: 10000 });

    console.log('Filling Kita Procedūra...');
    await page.getByRole('textbox', { name: /kita procedūra/i }).fill(' ');

    console.log('Filling Kodas (Mokėtojas už krovos)...');
    await page.locator('[id$=":moketojas:subjf-kodas"]').fill(PAYER_CODE);

    console.log('Filling Pavadinimas (Mokėtojas už krovos)...');
    await page.locator('[id$=":moketojas:subjf-pav"]').fill(PAYER_NAME);

    console.log('Filling Instrukcijos...');
    // Merge with whatever the field already holds (KIPIS may carry text from the lot), each line once.
    const instrField = page.locator('[id$=":prkr_info:instrukcijos"]');
    const existingInstr = await instrField.inputValue().catch(() => '');
    const instructions = getInstructions(row, packaging === 'bagged' ? bags : 0, existingInstr);
    if (existingInstr.trim()) console.log('Instrukcijos already held text — merged:', JSON.stringify(existingInstr));
    if (packaging === 'bagged' && !(bags > 0)) console.log('WARNING: no bag count (weight missing?) — "v.n.t" left in Instrukcijos');
    await instrField.fill(instructions);

    // Receiver's country (Gavėjas → Valstybė): KIPIS requires it before the Kroviniai tab opens,
    // and some lots leave it empty (Agrokoncernas's own ULSAN lot, 2026-11-10). Filled from the
    // company's setting (operator: "Lietuva only"), and only when empty — never over a value
    // KIPIS took from the lot.
    const countrySelect = page.locator('[id$=":prkr_info:gavejas:subjf-valst"]');
    const countryFilled = await fillCountryIfEmpty(page, countrySelect, owners.receiverCountryFor(company), `Gavėjas valstybė (${company}'s setting)`);
    // Sender's country (Siuntėjas → Valstybė): Pateikti is refused without it (operator,
    // 2026-11-10) — Lietuva, the same rule: only when KIPIS left it empty.
    const senderCountrySelect = page.locator('[id$=":prkr_info:siuntejas:subjf-valst"]');
    const senderCountryFilled = await fillCountryIfEmpty(page, senderCountrySelect, SENDER_COUNTRY, 'Siuntėjas valstybė');

    console.log('Checking Krovos darbų aktą tvirtinti automatiškai...');
    await page.getByLabel(/krovos darbų aktą tvirtinti automatiškai/i).check();

    console.log('Checking Generuoti važtaraštį automatiškai...');
    await page.getByLabel(/generuoti važtaraštį automatiškai/i).check();

    // Add transport entries — one per plate
    for (const plate of plates) {
      console.log(`Adding transport for plate: ${plate}`);

      console.log('Clicking Pridėti (Į autotransportą)...');

      // The transport section's own Pridėti (S71): a bare "first Pridėti on the page" would press
      // another section's button if KIPIS ever put one above it. Same selector as setTransportPlates.
      await page.locator('input[type="submit"][value="Pridėti"][name*=":prkr_info:transportas:"]').first().click();
      await page.waitForLoadState('networkidle');

      console.log('Filling Markė...');
      await page.getByRole('textbox', { name: /markė/i }).fill(' ');

      console.log('Filling Numeris...');
      await page.getByRole('textbox', { name: /numeris/i }).fill(plate);

      console.log('Clicking Saugoti...');
      await page.getByRole('button', { name: /saugoti/i }).click();
      await page.waitForLoadState('networkidle');

      console.log(`Transport added for plate: ${plate}`);
    }

    // Read back the main-tab fields now: adding a transport row re-renders the form, which is
    // where an earlier fill could be lost, and these fields may not be readable once the
    // Kroviniai tab is open.
    const fieldIssues = await readBackIssues([
      { field: 'Originalaus dokumento numeris (must stay empty)', locator: page.locator('[id$=":prkr_info:originaloNumeris"]'), expected: '' },
      { field: 'Mokėtojas — kodas',             locator: page.locator('[id$=":moketojas:subjf-kodas"]'),      expected: PAYER_CODE },
      { field: 'Mokėtojas — pavadinimas',       locator: page.locator('[id$=":moketojas:subjf-pav"]'),        expected: PAYER_NAME },
      { field: 'Instrukcijos',                  locator: page.locator('[id$=":prkr_info:instrukcijos"]'),     expected: instructions },
      ...(countryFilled ? [{ field: 'Gavėjas — valstybė', locator: countrySelect, expected: countryFilled, kind: 'selectedText' }] : []),
      ...(senderCountryFilled ? [{ field: 'Siuntėjas — valstybė', locator: senderCountrySelect, expected: senderCountryFilled, kind: 'selectedText' }] : []),
      { field: 'Krovos darbų aktą tvirtinti automatiškai', locator: page.locator('[id$=":prkr_info:patvirtintiKda"]'),       expected: true, kind: 'checked' },
      { field: 'Generuoti važtaraštį automatiškai',        locator: page.locator('[id$=":prkr_info:generuotiVaztarasti"]'), expected: true, kind: 'checked' },
      // A saved transport row shows its plate as text (input values do not count here).
      ...plates.map(p => ({ field: `Transportas ${p}`, locator: page.getByText(p), expected: p, kind: 'present' })),
    ]);
    lap('main tab filled, transport added');
    console.log('Navigating to Kroviniai tab...');
    await page.locator('a[onclick*="prkr_kroviniai"]').click();
    await page.waitForLoadState('networkidle');

    // Row text inputs: name contains "prkr_kroviniai" and ":0:", exclude checkboxes
    const rowInputs = page.locator('input[type="text"][name*="prkr_kroviniai"][name*=":0:"], input[type="number"][name*="prkr_kroviniai"][name*=":0:"]');
    // KIPIS validates the first tab before switching: a required field it wants (e.g. the
    // receiver's country, "Valstybė: Reikšmė privaloma", on Agrokoncernas's ULSAN lot,
    // 2026-11-10) keeps the form on Informacija. Report KIPIS's own message, not a timeout.
    try {
      await rowInputs.first().waitFor({ state: 'visible', timeout: 10000 });
    } catch {
      const messages = await page.locator('[class*="rror"], [class*="essage"], font[color="red"], span[style*="red"]')
        .evaluateAll(els => [...new Set(els.filter(e => e.offsetParent).map(e => e.textContent.replace(/\s+/g, ' ').trim()).filter(t => t && !/\*$/.test(t)))]);
      throw new Error(`KIPIS did not open the Kroviniai tab${messages.length ? ': ' + messages.join('; ') : ''} — the form is left open, not saved`);
    }

    console.log('Filling Svoris bruto, kg...');
    await rowInputs.nth(0).fill(String(total));

    if (packaging === 'bagged') {
      console.log('Filling Vietų skaičius...');
      await rowInputs.nth(2).fill(String(bags));
    } else {
      console.log('BULK — Vietų skaičius left empty');
    }

    console.log('Form fields filled.');

    fieldIssues.push(...await readBackIssues([
      { field: 'Svoris bruto, kg', locator: rowInputs.nth(0), expected: total, kind: 'number' },
      packaging === 'bagged'
        ? { field: 'Vietų skaičius', locator: rowInputs.nth(2), expected: bags, kind: 'number' }
        : { field: 'Vietų skaičius (must stay empty for BULK)', locator: rowInputs.nth(2), expected: '' },
    ]));
    fieldCheck = { ok: fieldIssues.length === 0, issues: fieldIssues };
    if (fieldCheck.ok) console.log('Field read-back PASSED: every filled value is on the form.');
    else {
      console.warn('Field read-back FAILED:');
      for (const i of fieldIssues) console.warn(`  ${i.field}: expected "${i.expected}", found "${i.found}"`);
    }

    lap('cargo line filled, read-back done');
    // No AI check before Saugoti (owner, 2026-11-27, S71; bulk since S52): it could only block on
    // values the field read-back above already compares exactly, and passed 126 of 126 filings.
    // RULES.md Rule 3 is met by the read-back: never save when it fails.
    check = { ok: true, skipped: true, issues: [], summary: 'no AI check — the field read-back verifies every value filled (S71)' };
    if (!fieldCheck.ok) {
      blocked = 'field read-back failed: ' + fieldIssues.map(i => `${i.field} expected "${i.expected}", found "${i.found}"`).join('; ');
    }

    if (DRY_RUN) {
      console.log('DRY RUN — PRK form filled but NOT saved. Review it in the browser and click Saugoti manually, or set KIPIS_DRY_RUN=false to auto-save the draft.');
      if (blocked) console.warn(`(would not have saved — ${blocked})`);
    } else if (blocked) {
      console.warn(`Not clicking Saugoti — ${blocked}. The form is left open in KIPIS for manual review.`);
    } else {
      console.log('Saving PRK draft (Saugoti)...');
      const saveBtn = page.locator('input[type="submit"][value="Saugoti"]:visible').last();
      await saveBtn.scrollIntoViewIfNeeded();
      saveClicked = true;
      await saveBtn.click();
      await page.waitForLoadState('networkidle');
      saved = await confirmSaved(page);
      submitted = true;
      console.log(`PRK draft saved: ${saved.number} (${saved.status}). Pateikti is HUMAN-ONLY — not pressed (see RULES.md).`);
      lap('saved (Saugoti confirmed)');
      // BB only: the cargo line's packaging. A failure here leaves the saved draft as it is and
      // tells the operator to set it by hand — it does not undo the filing.
      if (packaging === 'bagged') {
        try {
          await setBagPackaging(page, loadsFrom.lot);
          console.log('Pakuotės rūšis set: 43, Krepšys');
        } catch (err) {
          packagingWarning = `packaging not set — set Pakuotės rūšis to "43, Krepšys" by hand (${err.message})`;
          console.warn(`PRK ${saved.number}: ${packagingWarning}`);
        }
      }
    }

  } catch (error) {
    console.error('ERROR:', error.message);
    // A10: a failure after Saugoti was pressed may have saved a draft — the caller must never
    // retry it blindly (Rule 6).
    error.saveClicked = saveClicked;
    throw error;
  }

  // A block that reaches here came from the checks of a filled form: that form is still open.
  return { submitted, check, fieldCheck, blocked, formOpen: !!blocked, prkNumber: saved?.number || null, prkStatus: saved?.status || null, loadsFrom, packagingWarning };
}

// Bagged cargo: the PRK's cargo line must say Pakuotės rūšis "43, Krepšys" (bag), or Pateikti is
// refused (operator, 2026-11-10). On the saved draft, the lot number (Siuntos numeris, a link —
// e.g. 260924-001330-L) opens the cargo line ("KIPIS - Krovinys", same window); its packaging
// select defaults to "NE, Nesupakuota". The cargo line's Saugoti only stores it in the document
// and returns to the PRK ("Informacija apie krovinį išsaugota, nepamirškite išsaugoti
// dokumento!"), so the PRK is saved again, then the cargo line is reopened to read the value
// back. Amends a Ruošiamas draft only (RULES.md Rule 8); Pateikti is never touched.
const BAG_PACKAGING = /^43\s*,\s*krep/i;
async function openCargoLine(page, lot) {
  const link = page.locator('a', { hasText: new RegExp(`^\\s*${escapeRe(lot)}\\s*$`) }).first();
  if (!await link.count()) throw new Error(`the lot link ${lot} is not on the PRK page`);
  await link.click();
  await page.waitForLoadState('networkidle');
  const select = page.locator('[id$=":kr_informacija:pakuotesRusis"]');
  await select.waitFor({ state: 'visible', timeout: 15000 });
  return select;
}
const selectedText = select => select.evaluate(s => (s.selectedOptions[0]?.textContent || '').trim());

// Brings one of our saved drafts up to what Pateikti needs (for drafts filed before the run did it
// itself): the sender's country, then — bagged only — the cargo line's packaging. The page must
// show the draft. Each change is saved and the draft confirmed (number + Ruošiamas).
async function amendDraft(page, { lot, bagged }) {
  const done = [];
  const sender = page.locator('[id$=":prkr_info:siuntejas:subjf-valst"]');
  if (await fillCountryIfEmpty(page, sender, SENDER_COUNTRY, 'Siuntėjas valstybė')) {
    const docSave = page.locator('input[type="submit"][value="Saugoti"]:visible').last();
    await docSave.scrollIntoViewIfNeeded();
    await docSave.click();
    await page.waitForLoadState('networkidle');
    await confirmSaved(page);
    const now = await sender.evaluate(s => (s.selectedOptions[0]?.textContent || '').trim()).catch(() => '');
    if (now.toLowerCase() !== SENDER_COUNTRY.toLowerCase()) throw new Error(`after saving, Siuntėjas valstybė shows "${now}"`);
    done.push('sender country');
  }
  if (bagged && lot) {
    await setBagPackaging(page, lot);
    done.push('packaging');
  }
  return done;
}

async function setBagPackaging(page, lot) {
  let select = await openCargoLine(page, lot);
  if (!BAG_PACKAGING.test(await selectedText(select))) {
    const value = await select.evaluate((s, src) => {
      const re = new RegExp(src, 'i');
      const o = [...s.options].find(x => re.test(x.textContent.trim()));
      return o ? o.value : null;
    }, BAG_PACKAGING.source);
    if (!value) throw new Error('KIPIS has no "43, Krepšys" packaging option');
    console.log(`Setting Pakuotės rūšis: 43, Krepšys (lot ${lot})...`);
    await select.selectOption(value);
    await page.waitForLoadState('networkidle');
    const cargoSave = page.locator('input[type="submit"][value="Saugoti"]:visible');
    if (await cargoSave.count() !== 1) throw new Error(`expected one Saugoti on the cargo line, found ${await cargoSave.count()}`);
    await cargoSave.click();
    await page.waitForLoadState('networkidle');

    // Back on the PRK: save the document itself, and make sure it is still our Ruošiamas draft.
    const docSave = page.locator('input[type="submit"][value="Saugoti"]:visible').last();
    await docSave.scrollIntoViewIfNeeded();
    await docSave.click();
    await page.waitForLoadState('networkidle');
    await confirmSaved(page);

    select = await openCargoLine(page, lot);
    const after = await selectedText(select);
    if (!BAG_PACKAGING.test(after)) throw new Error(`after saving, the packaging shows "${after || '(nothing)'}", not 43, Krepšys`);
  }
  const back = page.locator('input[type="submit"][value="Atgal"]:visible');
  if (await back.count()) { await back.first().click(); await page.waitForLoadState('networkidle'); }
}

// After Saugoti, KIPIS swaps the header "Naujas dokumentas" for
// "Prašymas krovai: 260720-005851-PRK, Ruošiamas, Saugojimo vieta -> Autotransportas".
// That header is the proof of the save (ROADMAP A3) and carries the PRK number (A4). No header →
// not saved as far as we can tell: throw, so the order is never marked done on a guess. If KIPIS
// did save it after all, a rerun finds that PRK on the lot (Rule 6) instead of filing another.
async function confirmSaved(page, timeout = 20000) {
  const header = page.getByText(/Prašymas krovai:\s*\d{6}-\d{6}-PRK/).first();
  try {
    await header.waitFor({ state: 'visible', timeout });
  } catch {
    throw new Error('Saugoti was pressed, but KIPIS shows no saved PRK number — not counting it as saved. Check the form in KIPIS.');
  }
  const text = squash(await header.textContent());
  const m = text.match(/(\d{6}-\d{6}-PRK)\s*,\s*([^,]+)/);
  if (!m) throw new Error(`Saved-document header not understood: "${text}"`);
  const status = m[2].trim();
  if (!/^ruošiamas$/i.test(status)) {
    throw new Error(`PRK ${m[1]} was saved with status "${status}", expected Ruošiamas — check it in KIPIS`);
  }
  return { number: m[1], status };
}

// S59 (owner, 2026-11-13): "when corrections happen and a PRK needs to be amended — just amend it.
// Open the PRK and correct the plates." The page must already show OUR Ruošiamas draft (opened
// from the Ruošiamas list). The transport section ("Į autotransportą") holds one row per truck with
// the plates in Numeris ("MML745", or "ABC123/DEF456"). The old row is removed with the SECTION's
// own Šalinti (its confirm button lives in #transportas_jspf_remove — never the document's
// Šalinti, which deletes the whole PRK), the new one added the way filing adds it (Pridėti →
// Markė " " → Numeris → Saugoti), the table read back, then the document saved and checked to be
// still our Ruošiamas draft. Returns { number, before, after }. Throws on any doubt — the draft is
// then left as KIPIS shows it (nothing is saved after a failed step).
async function setTransportPlates(page, number, newPlate) {
  const want = kipisPlate(newPlate);
  const section = page.locator('tbody[id$=":prkr_info:transportas:_id896:tbody_element"], tbody[id*=":prkr_info:transportas:"][id$=":tbody_element"]').first();
  const readRows = async () => (await section.locator('tr').evaluateAll(trs => trs.map(tr =>
    [...tr.children].map(td => td.textContent.replace(/ /g, ' ').replace(/\s+/g, ' ').trim()))))
    .filter(cells => cells.length >= 5).map(cells => cells[4]);
  if (!await section.count()) throw new Error('the transport table ("Į autotransportą") is not on the page');
  const before = await readRows();
  console.log(`Plates on ${number} before: ${before.join(', ') || '(none)'} → ${want}`);
  if (before.length === 1 && plateKey(before[0]) === plateKey(want)) return { number, before, after: before, unchanged: true };
  if (before.length > 1) throw new Error(`${number} has ${before.length} transport rows (${before.join(', ')}) — not changed automatically`);

  if (before.length === 1) {
    await section.locator('input[type="checkbox"]').first().check();
    await page.locator('input[type="button"][value="Šalinti"][onclick*="transportas_jspf_remove"]').click();
    const confirm = page.locator('#transportas_jspf_remove input[type="submit"][value="Šalinti"]');
    await confirm.waitFor({ state: 'visible', timeout: 5000 });
    // steps.md "Three different Šalinti buttons": only the transport section's confirm may be
    // pressed — its name is …:prkr_info:transportas:… (the document's is not). Anything else: stop.
    const confirmName = await confirm.getAttribute('name');
    if (!/:prkr_info:transportas:/.test(confirmName || '')) throw new Error(`the Šalinti confirm button is "${confirmName}", not the transport section's — stopped`);
    console.log(`Removing transport row ${before[0]}...`);
    await confirm.click();
    await page.waitForLoadState('networkidle');
    const left = await readRows().catch(() => []);
    if (left.length) throw new Error(`the old transport row is still there after Šalinti (${left.join(', ')})`);
  }

  console.log(`Adding transport ${want}...`);
  await page.locator('input[type="submit"][value="Pridėti"][name*=":prkr_info:transportas:"]').first().click();
  await page.waitForLoadState('networkidle');
  await page.getByRole('textbox', { name: /markė/i }).fill(' ');
  await page.getByRole('textbox', { name: /numeris/i }).fill(want);
  await page.getByRole('button', { name: /saugoti/i }).click();
  await page.waitForLoadState('networkidle');

  const after = await readRows();
  if (after.length !== 1 || plateKey(after[0]) !== plateKey(want)) {
    throw new Error(`after adding, the transport table shows ${after.join(', ') || '(none)'} — expected only ${want}; the draft is not saved`);
  }
  console.log(`Saving ${number} (document Saugoti)...`);
  const docSave = page.locator('input[type="submit"][value="Saugoti"]:visible').last();
  await docSave.scrollIntoViewIfNeeded();
  await docSave.click();
  await page.waitForLoadState('networkidle');
  const saved = await confirmSaved(page);
  if (saved.number !== number) throw new Error(`after saving KIPIS shows ${saved.number}, not ${number}`);
  const final = await readRows();
  if (final.length !== 1 || plateKey(final[0]) !== plateKey(want)) throw new Error(`after saving, ${number} shows ${final.join(', ') || '(no transport)'} — expected ${want}`);
  console.log(`Plates on ${number} are now ${final[0]} (saved, ${saved.status})`);
  return { number, before, after: final };
}

// S62 (owner, 2026-11-16): "after manual input of 24000 kg it didn't automatically amend the
// weight. It should." What a draft's weight is made of, from the order as it stands now — the same
// arithmetic as filing: bagged = net / bag size bags, gross = the operator's gross or net + 1 kg
// per bag; bulk = no bags, gross = the operator's gross or the net.
function draftWeights(order) {
  const weight = Number(String(order.weight ?? '').replace(/[\s,]/g, '')) || 0;
  const gross  = Number(String(order.grossWeight ?? '').replace(/[\s,]/g, '')) || 0;
  if (!(weight > 0)) return null;
  if (order.bulk) return { bagged: false, weight, bags: 0, total: gross || weight };
  const bagKg = getBagKg(order.cargo);
  const bags  = Math.round(weight / bagKg);
  return { bagged: true, weight, bagKg, bags, total: gross || weight + bags };
}

// Corrects the weight on OUR saved Ruošiamas draft (RULES.md Rule 8). The page must already show
// it (opened from the Ruošiamas list). Changes exactly what filing typed from the weight: the
// Kroviniai row's Svoris bruto and (bagged) Vietų skaičius, and the bag count in the Instrukcijos
// loading line — every other line of the text is kept. Each value is read back before the
// document's Saugoti; any doubt throws first, leaving the draft as it was saved. After Saugoti the
// draft must still be the same number, Ruošiamas, and show the new values.
async function setDraftWeight(page, number, { total, bags, bagged }) {
  if (!(total > 0) || (bagged && !(bags > 0))) throw new Error(`no usable weight to put on ${number} (gross ${total}, bags ${bags})`);
  const instrField = page.locator('[id$=":prkr_info:instrukcijos"]');
  const openTab = async re => {
    const tab = page.locator('a:visible', { hasText: re }).first();
    if (!await tab.count()) throw new Error(`tab ${re} is not on the PRK page`);
    await tab.click();
    await page.waitForLoadState('networkidle');
  };
  const rowInputs = page.locator('input[type="text"][name*="prkr_kroviniai"][name*=":0:"], input[type="number"][name*="prkr_kroviniai"][name*=":0:"]');
  const num = async loc => Number(String(await loc.inputValue()).replace(/[\s,]/g, '')) || 0;

  // Informacija: the loading line's bag count.
  await instrField.waitFor({ state: 'visible', timeout: 15000 });
  const instrBefore = await instrField.inputValue();
  const instrWant   = bagged ? composeBagInstructions([instrBefore], bags) : instrBefore;
  if (bagged && instrWant !== instrBefore) await instrField.fill(instrWant);

  // Kroviniai: gross weight and number of places.
  await openTab(/^\s*Kroviniai\s*$/);
  await rowInputs.first().waitFor({ state: 'visible', timeout: 15000 });
  if (await page.locator('input[name*="prkr_kroviniai"][name*=":1:"]').count()) throw new Error(`${number} has more than one cargo line — not changed automatically`);
  const before = { total: await num(rowInputs.nth(0)), bags: await num(rowInputs.nth(2)) };
  console.log(`Weight on ${number} before: gross ${before.total}, places ${before.bags || '(empty)'} → gross ${total}${bagged ? `, places ${bags}` : ''}`);
  if (before.total === total && (!bagged || before.bags === bags) && instrWant === instrBefore) return { number, before, after: before, unchanged: true };
  await rowInputs.nth(0).fill(String(total));
  if (bagged) await rowInputs.nth(2).fill(String(bags));
  const rowChecks = () => readBackIssues([
    { field: 'Svoris bruto, kg', locator: rowInputs.nth(0), expected: total, kind: 'number' },
    ...(bagged ? [{ field: 'Vietų skaičius', locator: rowInputs.nth(2), expected: bags, kind: 'number' }] : []),
  ]);
  const show = issues => issues.map(i => `${i.field} expected "${i.expected}", found "${i.found}"`).join('; ');
  let issues = await rowChecks();
  if (issues.length) throw new Error(`before saving: ${show(issues)} — the draft is not saved`);

  console.log(`Saving ${number} (document Saugoti)...`);
  const docSave = page.locator('input[type="submit"][value="Saugoti"]:visible').last();
  await docSave.scrollIntoViewIfNeeded();
  await docSave.click();
  await page.waitForLoadState('networkidle');
  const saved = await confirmSaved(page);
  if (saved.number !== number) throw new Error(`after saving KIPIS shows ${saved.number}, not ${number}`);

  // Read both tabs again from the saved document.
  if (!await rowInputs.first().isVisible().catch(() => false)) await openTab(/^\s*Kroviniai\s*$/);
  await rowInputs.first().waitFor({ state: 'visible', timeout: 15000 });
  issues = await rowChecks();
  await openTab(/^\s*Informacija\s*$/);
  await instrField.waitFor({ state: 'visible', timeout: 15000 });
  issues.push(...await readBackIssues([{ field: 'Instrukcijos', locator: instrField, expected: instrWant }]));
  if (issues.length) throw new Error(`after saving, ${number} shows: ${show(issues)}`);
  console.log(`Weight on ${number} is now gross ${total}${bagged ? `, ${bags} places` : ''} (saved, ${saved.status})`);
  return { number, before, after: { total, bags: bagged ? bags : 0 } };
}

module.exports = { navigateToCargo, prepareFiling, getInstructions, findRowByPlate, searchLots, isOurStorage, isRecentDoc, getBagKg, confirmSaved, setBagPackaging, amendDraft, setTransportPlates, kipisPlate, draftWeights, setDraftWeight };
