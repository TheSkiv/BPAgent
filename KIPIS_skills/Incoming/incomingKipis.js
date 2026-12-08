// Incoming Yara trucks in KIPIS (workflows/yara-truck-incoming-non-eu.md, …-eu.md; steps.md here):
// the VZT (Autotransporto važtaraštis) and the PRK made from it, each filled from the truck's
// documents and saved as a draft (Saugoti). Pateikti is human-only (RULES.md Rule 1): every click
// goes through assertNotPateikti(), and the caller runs this inside withAutomation().
// Every value comes from the truck's documents (Rule 4); a missing one stops the run with the
// reason, nothing is guessed. The BDK is not automated yet: its LRN rule is an open question.

const { assertNotPateikti } = require('../safePage');

const TERMINAL = 'Klaipėdos konteinerių terminalas, UAB';
const STORAGE = 'Vieta Ro-Ro ir generalinių krovinių terminalo sand';   // the sandėlis, not the aikštelė
const PACKAGING = 'PB, Padėklas';                                        // open question: PB or PD
const INSTRUCTIONS = 'Sumarkeruoti pagal atvykimo transporta, esant pazeidimams padaryti fotofiksacija ir pranesti BPA atstovams. Krovinys iškraunamas tik į UAB BPA nuomojamus sandėlius. Norint iškrauti krovinį į Terminalo sandėlius, prašome pateikti prašymą el. paštu, ir iškrovimą vykdyti tik gavus UAB BPA patvirtinimą.';
// KIPIS's own country names (select options).
const COUNTRY = { GB: 'Dž.Britanija', NL: 'Nyderlandai', LT: 'Lietuva', LV: 'Latvija', EE: 'Estija', FI: 'Suomija', PL: 'Lenkija', DE: 'Vokietija', SE: 'Švedija', DK: 'Danija', NO: 'Norvegija', BE: 'Belgija', FR: 'Prancūzija', UA: 'Ukraina' };

class Stop extends Error {}   // a missing value or an unexpected page: stop, nothing more is done

const settle = page => page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
const bodyText = page => page.evaluate(() => document.body ? document.body.innerText : '').catch(() => '');

async function click(page, sel, nth = 0) {
  const el = page.locator(sel).nth(nth);
  await el.waitFor({ state: 'visible', timeout: 15000 });
  await assertNotPateikti(el);
  await el.click();
  await settle(page);
}
// The one visible button with this label (several hidden ones share it on KIPIS pages).
async function clickOnly(page, value) {
  const el = page.locator(`input[type=submit][value="${value}"]:visible`);
  const n = await el.count();
  if (n !== 1) throw new Stop(`expected one visible "${value}" button, found ${n}`);
  await assertNotPateikti(el);
  await el.click();
  await settle(page);
}
async function fill(page, sel, value) {
  const el = page.locator(sel).first();
  await el.waitFor({ state: 'visible', timeout: 15000 });
  await el.fill(String(value));
  await el.press('Tab');
  await settle(page);
}
async function select(page, sel, text) {
  const el = page.locator(sel).first();
  await el.waitFor({ state: 'visible', timeout: 15000 });
  const opts = await el.locator('option').evaluateAll(os => os.map(o => ({ value: o.value, text: o.textContent.replace(/\s+/g, ' ').trim() })));
  const hit = opts.find(o => o.text === text) || opts.find(o => o.text.startsWith(text));
  if (!hit) throw new Stop(`no option "${text}" in ${sel}`);
  await el.selectOption(hit.value);
  await settle(page);
}
const value = (page, sel) => page.locator(sel).first().inputValue().catch(() => null);

// "Autotransporto važtaraštis: 261207-005676-VZT, Pateiktas, Atvyksta", "Prašymas krovai: …-PRK, Ruošiamas, …"
async function header(page, type) {
  const m = (await bodyText(page)).match(new RegExp(`(\\d{6}-\\d{6}-${type})\\s*,\\s*([^,\\n\\t]+)`));   // BDK headers go on after a tab (weekday, name)
  return m ? { number: m[1], status: m[2].trim() } : null;
}

// Opens a document by number (Universali paieška). KIPIS now and then answers the quick double
// submit with "Užklausa negalioja…" — then once more.
async function openDoc(page, number) {
  const type = number.slice(-3);
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.locator('input.ieskojimoMygtukas').first().click();
    const input = page.locator('[id$=":ieskomasNumeris"]');
    await input.waitFor({ state: 'visible', timeout: 10000 });
    await input.fill(number);
    await input.press('Tab');
    await settle(page);
    await page.locator('[id$=":paieskosMygtukas"]').click();
    await settle(page);
    await page.getByText(new RegExp(`${number}\\s*,`)).first().waitFor({ timeout: 10000 }).catch(() => {});
    const h = await header(page, type);
    if (h && h.number === number) return h;
  }
  throw new Stop(`${number} did not open`);
}

async function status(page, number) { return (await openDoc(page, number)).status; }

const SUBMITTED = /^(Pateiktas|Patvirtintas|Priimtas sprendimas|Atliktas|Užbaigtas)$/i;

// ── VZT ──────────────────────────────────────────────────────────────────────
function vztData(t) {
  const tr = t.transit || {};
  const s = tr.sender || {}, c = tr.consignee || {};
  const items = tr.items || [];
  const need = [];
  if (!t.plates) need.push('plates');
  if (!s.short || !COUNTRY[s.country]) need.push(`sender / its country (${s.country || '?'})`);
  if (!c.short || !COUNTRY[c.country]) need.push(`receiver / its country (${c.country || '?'})`);
  if (!c.street || !c.postcode || !c.city) need.push('receiver address');
  if (!items.length) need.push('goods');
  items.forEach((i, n) => {
    if (!i.name) need.push(`item ${n + 1} name`);
    if (!/^\d{6}$/.test(String(i.hs || ''))) need.push(`item ${n + 1} HS code`);
    if (!(i.gross > 0)) need.push(`item ${n + 1} gross kg`);
    if (!(i.packages > 0)) need.push(`item ${n + 1} pallets`);
  });
  if (!t.eu && !tr.mrn) need.push('MRN (transit declaration)');
  if (need.length) throw new Stop(`missing: ${need.join(', ')}`);
  return { plates: t.plates, sender: s, consignee: c, items, mrn: tr.mrn, eu: !!t.eu };
}

async function pickHs(page, hs) {
  await fill(page, '[id$=":fKodas"]', hs);
  await click(page, 'input[type=submit][value="Filtruoti/Atnaujinti"]');
  // Each result row: a radio (inside a nested table), the 10-digit code, the name.
  const radios = page.locator('input[type=radio]:visible');
  const rows = await radios.evaluateAll(rs => rs.map(r => (r.closest('tr.odd, tr.even') || r.closest('table')?.closest('tr') || r).innerText.replace(/\s+/g, ' ').trim()));
  const want = hs.padEnd(10, '0');
  let idx = rows.findIndex(r => r.includes(want));
  if (idx < 0 && rows.length === 1 && rows[0].includes(hs)) idx = 0;
  if (idx < 0) throw new Stop(`HS ${hs}: ${rows.length} rows, none is ${want}`);
  await radios.nth(idx).check();
  await click(page, 'input[type=submit][value="Pasirinkti"]');
}

async function addItem(page, it, d) {
  await click(page, 'input[type=submit][value="Pridėti"][name*=":vaz_kroviniai:"]');
  await fill(page, '[id$=":kr_informacija:pavadinimas"]', it.name);
  await click(page, 'input[type=submit][value="..."][name*=":kr_informacija:"]');
  await pickHs(page, it.hs);
  // The truck's own row under "Kiekis autotransporte": gross, net, volume, places, quantity.
  const row = page.locator('input[type=text][name*=":kr_informacija:"][name*=":0:"]');
  if (await row.count() !== 5) throw new Stop(`the transport row has ${await row.count()} boxes, expected 5`);
  // Net weight is never entered (owner, 2026-12-07): gross and places only, both boxes left empty.
  // (If net were entered it would have to be in both places, or KIPIS refuses with
  // "Nesutampa krovinio ir suminis transporto kiekis".)
  await row.nth(0).fill(String(it.gross));
  await row.nth(3).fill(String(it.packages));
  await fill(page, '[id$=":kr_informacija:svorisBruto"]', it.gross);
  await fill(page, '[id$=":kr_informacija:vietuSkaicius"]', it.packages);
  await select(page, '[id$=":kr_informacija:pakuotesRusis"]', PACKAGING);
  if (d.eu) {
    await select(page, '[id$=":kr_informacija:statusas"]', 'C');                 // Community goods
  } else {
    await select(page, '[id$=":kr_informacija:procedurosTipai"]', 'Tranzito deklaracija');
    await select(page, '[id$=":kr_informacija:uzbProcedura"]', 'Taip');
    await fill(page, '[id$=":kr_informacija:deklaracijosMrn"]', d.mrn);
  }
  // Rule 3: read back before saving.
  const back = {
    name: await value(page, '[id$=":kr_informacija:pavadinimas"]'),
    gross: await value(page, '[id$=":kr_informacija:svorisBruto"]'),
    places: await value(page, '[id$=":kr_informacija:vietuSkaicius"]'),
  };
  if (back.name !== it.name || Number(back.gross) !== Number(it.gross) || Number(back.places) !== Number(it.packages)) {
    throw new Stop(`cargo line read back wrong: ${JSON.stringify(back)}`);
  }
  await clickOnly(page, 'Saugoti');
  const text = await bodyText(page);
  if (!/Informacija apie krovinį išsaugota/.test(text)) {
    const err = (text.match(/[^\n]*\(Klaidos ID[^\n]*/) || [''])[0];
    throw new Stop(`cargo line not saved${err ? ': ' + err.trim() : ''}`);
  }
}

// Creates and saves the VZT; returns { number, status, warnings }.
async function fillVzt(page, t) {
  const d = vztData(t);
  await page.locator('text=Gabenimas').first().click();
  await page.locator('td.kipisMenuItemText', { hasText: /^Važtaraščiai$/ }).first().click();
  await settle(page);
  await click(page, 'input[type=button][value="Sukurti"]');
  await click(page, 'input[type=submit][value="Autotransporto važtaraštis"]');

  await fill(page, '[id$=":avaz_informacija:originaloNumeris"]', d.plates);
  await select(page, '[id$=":avaz_informacija:krovosImone"]', TERMINAL);
  await fill(page, '[id$=":siuntejas:subjf-pav"]', d.sender.short);
  await select(page, '[id$=":siuntejas:subjf-valst"]', COUNTRY[d.sender.country]);
  await fill(page, '[id$=":gavejas:subjf-pav"]', d.consignee.short);
  await select(page, '[id$=":gavejas:subjf-valst"]', COUNTRY[d.consignee.country]);
  await select(page, '[id$=":pakrovimoValstybe"]', COUNTRY[d.sender.country]);
  // Receiver address: the second "..." of the receiver block (Kodas, then Adresas). KIPIS refuses
  // Pateikti without it.
  await click(page, 'input[type=submit][value="..."][name*=":avaz_informacija:gavejas:"]', 1);
  if (!await page.locator('[id$=":gatve"]').isVisible().catch(() => false)) throw new Stop('the receiver address page did not open');
  await fill(page, '[id$=":gatve"]', d.consignee.street);
  if (d.consignee.number) await fill(page, '[id$=":numeris"]', d.consignee.number);
  await fill(page, '[id$=":pastoKodas"]', d.consignee.postcode);
  await fill(page, '[id$=":miestas"]', d.consignee.city);
  await clickOnly(page, 'Saugoti');

  await click(page, 'a:text-is("Transportas")');
  await click(page, 'input[type=submit][value="Pridėti"][name*=":avaz_transportas:"]');
  await fill(page, '[id$=":transportasMarke"]', ' ');
  await fill(page, '[id$=":numeris"]', d.plates);
  await clickOnly(page, 'Saugoti');

  await click(page, 'a:text-is("Kroviniai")');
  for (const it of d.items) await addItem(page, it, d);

  // Rule 3: the cargo table's total before the document is saved.
  const total = d.items.reduce((s, i) => s + Number(i.gross), 0);
  const m = (await bodyText(page)).match(/Bendras svoris bruto, kg\s*([\d.,]+)/);
  if (!m || Number(m[1].replace(',', '.')) !== total) throw new Stop(`total gross on the page ${m ? m[1] : '?'} ≠ ${total}`);

  await clickOnly(page, 'Saugoti');
  const h = await header(page, 'VZT');
  if (!h) throw new Stop('the VZT was not saved (no number on the page)');
  return { ...h, warnings: [] };
}

// ── PRK from the submitted VZT ───────────────────────────────────────────────
async function fillPrk(page, t) {
  const h = await openDoc(page, t.kipis.VZT);
  if (!SUBMITTED.test(h.status)) throw new Stop(`VZT ${h.number} is ${h.status}, not submitted`);
  await click(page, 'input[type=button][value="Krauti"]');
  await select(page, '[id$=":krovosImone"]', TERMINAL);
  await select(page, '[id$=":paskirtiesVieta"]', 'Saugojimo vieta');
  await click(page, 'input[type=submit][value="Krauti"]');
  if (!await page.locator('[id$=":prkr_info:saugojimoVieta"]').isVisible().catch(() => false)) throw new Stop('the PRK form did not open');
  // Non-EU goods go on to a BDK (temporary storage); EU goods do not.
  if (!t.eu) await fill(page, '[id$=":prkr_info:kitaProcedura"]', 'BDK');
  await select(page, '[id$=":prkr_info:saugojimoVieta"]', STORAGE);
  await page.locator('[id$=":prkr_info:patvirtintiKda"]').first().setChecked(true);
  await settle(page);
  await fill(page, '[id$=":prkr_info:instrukcijos"]', INSTRUCTIONS);
  const back = {
    kita: await value(page, '[id$=":prkr_info:kitaProcedura"]'),
    instr: await value(page, '[id$=":prkr_info:instrukcijos"]'),
  };
  if ((back.kita || '') !== (t.eu ? '' : 'BDK') || back.instr !== INSTRUCTIONS) throw new Stop(`PRK read back wrong: ${JSON.stringify(back)}`);
  await clickOnly(page, 'Saugoti');
  const p = await header(page, 'PRK');
  if (!p) throw new Stop('the PRK was not saved (no number on the page)');
  return { ...p, warnings: [] };
}

// ── BDK (Laikinojo saugojimo deklaracija) from the submitted PRK — non-EU goods only ─────────
// LRN (deklarantoNumeris) must be unique in KIPIS (owner, 2026-12-07): the plates first; if KIPIS
// says that number already exists, the plates + "-01", "-02", … ("MHO004//TO826-03").
const BDK_PLACE = 'LV0151 - Minijos g. 180, Klaipėda';
const LRN_TAKEN = /egzistuoj|unikal|jau (yra|naudojam|užregistruot)|dublik|already exists/i;

async function errorText(page) {
  const text = await bodyText(page);
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  return lines.filter(l => /klaid|egzistuoj|unikal|privaloma|neteising|negalima|jau /i.test(l) && l.length < 300).slice(0, 3).join(' | ');
}

async function fillBdk(page, t) {
  if (t.eu) throw new Stop('EU goods have no BDK');
  if (!t.plates) throw new Stop('missing: plates (for the LRN)');
  const h = await openDoc(page, t.kipis.PRK);
  if (!SUBMITTED.test(h.status)) throw new Stop(`PRK ${h.number} is ${h.status}, not submitted`);
  await page.locator('input[type=button][value="Forminti laikinąjį saugojimą"]:visible').first().click();
  await settle(page);
  // The dialog (Prekės: Visos, the default) is shown by script after the click, not by a page load:
  // wait for its submit to become visible before clicking it.
  await page.locator('input[type=submit][value="Forminti laikinąjį saugojimą"]:visible').first()
    .waitFor({ state: 'visible', timeout: 15000 })
    .catch(() => { throw new Stop('the "Forminti laikinąjį saugojimą" dialog did not open'); });
  await clickOnly(page, 'Forminti laikinąjį saugojimą');
  if (!await page.locator('[id$=":bdk_info:deklarantoNumeris"]').isVisible().catch(() => false)) throw new Stop('the BDK form did not open');
  await page.locator('[id$=":bdk_info:prekesPateiktiAuto"]').first().setChecked(true);   // arrival = presentation time
  await settle(page);
  await select(page, '[id$=":bdk_info:ieBuvimoVietosKodas"]', BDK_PLACE);
  const tried = [], refused = [];   // KIPIS's own words for a taken LRN go on the truck
  for (let n = 0; n <= 9; n++) {
    const lrn = n ? `${t.plates}-${String(n).padStart(2, '0')}` : t.plates;
    tried.push(lrn);
    await fill(page, '[id$=":bdk_info:deklarantoNumeris"]', lrn);
    if (await value(page, '[id$=":bdk_info:deklarantoNumeris"]') !== lrn) throw new Stop(`LRN read back wrong (wanted ${lrn})`);
    await clickOnly(page, 'Saugoti');
    const b = await header(page, 'BDK');
    if (b) return { ...b, lrn, warnings: refused.map(r => `refused ${r}`) };
    const err = await errorText(page);
    refused.push(`${lrn}: ${err}`);
    if (!LRN_TAKEN.test(err)) throw new Stop(`the BDK was not saved with LRN ${lrn}${err ? ': ' + err : ' (no number, no message)'}`);
    if (!await page.locator('[id$=":bdk_info:deklarantoNumeris"]').isVisible().catch(() => false)) throw new Stop(`LRN ${lrn} taken, and the form is gone: ${err}`);
  }
  throw new Stop(`every LRN tried is taken: ${tried.join(', ')}`);
}

module.exports = { fillVzt, fillPrk, fillBdk, status, openDoc, vztData, Stop, SUBMITTED, COUNTRY,
  click, clickOnly, fill, select, value, header, settle, bodyText, errorText, INSTRUCTIONS, TERMINAL };
