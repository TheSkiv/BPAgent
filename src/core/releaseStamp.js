// The release number on the waybill (važtaraštis) before it is printed (owner, 2026-11-11): "for
// us and the client to know which release it belongs to". The waybill comes with the order email
// as a PDF; PortSystem adds one line below everything else on the page — unless the release is
// already on it (Linas Agro's slips print it as "Krovos numeris 2282853" for Helm 228285-3). The
// PDF is changed in memory only and shown for printing; nothing is stored on the PC.
const path            = require('path');
const owners          = require('./owners');
const senderCompanies = require('./senderCompanies');

// Leading zeros dropped: Avilda CMRs write Yara's invoice 620860510 as "Inv 0620860510".
const digits = s => String(s || '').replace(/\D/g, '').replace(/^0+/, '');
// As the office writes it in the CMR's box 5 (owner's examples, 2026-11-11): Yara
// "Inv. 620860208 / DL 697212772 / Kont. 30289935"; Helm "Release 291568".
const SHORT = { Invoice: 'Inv.', Delivery: 'DL', Contract: 'Kont.', Release: 'Release' };
const releaseText = rel => rel.numbers.map(n => `${SHORT[n.label] || n.label} ${n.value}`).join(' / ');

// The releases an order can belong to. Filed orders recorded their release line (seller, buyer,
// vessel, product); others are matched like the filing does (company's buyer + cargo). One line
// can hold two releases (Linas Agro: TSP on OSLO CARRIER 2 is 228285-3 and 256589) — all are
// returned; the waybill itself, or the operator, says which. Own cargo has no release.
async function releasesFor(order) {
  if (order.loadsFrom?.source === 'own') return { own: true, releases: [] };
  const rows = await owners.fetchReleases();
  let mine;
  if (order.loadsFrom?.releaseKey) {
    // A release from our book with no vessel yet (Helm's emails name none) belongs to the filed
    // line when seller, buyer and product agree — it took the vessel from the stock report when
    // the truck was filed. Without it UHB Agro's new 297713 was never offered as the release a
    // truck goes on to once 296792 ran out (NLO546//GY497, 2026-12-02).
    const [seller, buyer, vessel, product] = order.loadsFrom.releaseKey.split('|');
    mine = rows.filter(r => owners.releaseKey(r) === order.loadsFrom.releaseKey)
      .concat(rows.filter(r => !r.vessel && r.fromBook && r.seller === seller && r.buyer === buyer
        && (r.product === product || owners.releaseMatches(order.cargo, r.product))).map(r => ({ ...r, vessel })));
  } else {
    const company = senderCompanies.deriveCompany(order.email?.from || '');
    const { buyer } = owners.buyerFor(company, rows);
    mine = buyer ? rows.filter(r => r.buyer === buyer && owners.releaseMatches(order.cargo, r.product)) : [];
  }
  const seen = new Set();
  const releases = [];
  for (const r of mine) {
    if (!r.numbers.length) continue;
    const id = r.numbers.map(n => n.value).join('|');
    if (seen.has(id)) continue;
    seen.add(id);
    releases.push({ id, seller: r.seller, buyer: r.buyer, vessel: r.vessel, product: r.product, remainingKg: r.remainingKg, numbers: r.numbers, text: releaseText(r) });
  }
  return { own: false, releases };
}

async function pdfjs() {
  return import('pdfjs-dist/legacy/build/pdf.mjs');
}

// Text of every page with positions (PDF points, y from the bottom).
async function readPages(buffer) {
  const { getDocument } = await pdfjs();
  const fonts = path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts').replace(/\\/g, '/') + '/';
  const doc = await getDocument({ data: new Uint8Array(buffer), standardFontDataUrl: fonts, useSystemFonts: false, isEvalSupported: false, verbosity: 0 }).promise;
  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const { width, height } = page.getViewport({ scale: 1 });
    const items = (await page.getTextContent()).items
      .filter(i => i.str && i.str.trim())
      .map(i => ({ str: i.str, x: i.transform[4], y: i.transform[5], h: Math.abs(i.transform[3]) || 10 }));
    pages.push({ width, height, items });
  }
  await doc.destroy();
  return pages;
}

// Is this release already printed on the document? A number counts when it stands on its own as
// a number token, dashes ignored ("228285-3" = "2282853"); never as part of a longer number.
function foundOn(pages, release) {
  const tokens = new Set();
  for (const p of pages) for (const i of p.items) for (const t of i.str.split(/[^\d-]+/)) if (digits(t).length >= 5) tokens.add(digits(t));
  return release.numbers.some(n => digits(n.value).length >= 5 && tokens.has(digits(n.value)));
}

// One bold line under the lowest text of the last page (a "1/1" page counter does not count),
// left-aligned with the page's text. No room below → above the top line instead.
async function stamp(buffer, release) {
  const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
  const pages = await readPages(buffer);
  const last = pages[pages.length - 1];
  const body = last.items.filter(i => !/^\s*\d+\s*\/\s*\d+\s*$/.test(i.str) && !/^--.*--$/.test(i.str.trim()));
  const text = release.text;
  const size = 11;
  const left = body.length ? Math.min(...body.map(i => i.x)) : 40;
  const lowest = body.length ? Math.min(...body.map(i => i.y)) : last.height - 60;
  let y = lowest - size - 10;
  if (y < 18) y = Math.min(last.height - 16, (body.length ? Math.max(...body.map(i => i.y + i.h)) : last.height - 40) + 8);
  const x = Math.max(18, left);

  // Appended to the untouched original (owner, 2026-11-30): a waybill re-saved by pdf-lib printed
  // with its text shifted up and the tops of the letters cut, though it looked right on screen.
  const appended = await appendUpdate(buffer, { text, x, y, size }).catch(err => {
    console.warn(`Waybill: could not append the release (${err.message}); re-saving the whole PDF instead`);
    return null;
  });
  if (appended) return appended;
  const { PrintScaling } = require('pdf-lib');
  const pdf = await PDFDocument.load(buffer);
  const page = pdf.getPages()[pdf.getPageCount() - 1];
  const font = await pdf.embedFont(StandardFonts.HelveticaBold);
  page.drawText(text, { x, y, size, font, color: rgb(0, 0, 0) });
  pdf.catalog.getOrCreateViewerPreferences().setPrintScaling(PrintScaling.None);
  return Buffer.from(await pdf.save());
}

// "Print at actual size" for a waybill sent unchanged (owner, 2026-11-30): Chrome otherwise fits
// the page to the paper, so the printout sat higher than the same file printed from the email.
// A file it cannot be appended to goes out as it came.
async function actualSize(buffer) {
  return appendUpdate(buffer, null).catch(err => {
    console.warn(`Waybill: print size not set (${err.message}); sent as it came`);
    return buffer;
  });
}

// A PDF incremental update: the original bytes stay exactly as they came, and the changed objects
// are added after them with their own cross-reference section. Always: the catalog with
// /ViewerPreferences /PrintScaling /None, so Chrome prints at actual size instead of fitting the
// page. With `line`: also a new version of the last page (its old content plus one line of text).
// Only for files with a classic xref table and no encryption; anything else throws.
async function appendUpdate(buffer, line) {
  const { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef } = require('pdf-lib');
  const tail = buffer.subarray(Math.max(0, buffer.length - 1024)).toString('latin1');
  const sx = tail.match(/startxref\s+(\d+)\s+%%EOF\s*$/);
  if (!sx) throw new Error('no startxref at the end');
  const prev = Number(sx[1]);
  if (buffer.subarray(prev, prev + 4).toString('latin1') !== 'xref') throw new Error('cross-reference stream, not a table');

  const pdf = await PDFDocument.load(buffer, { updateMetadata: false });
  const { Root, Info, Encrypt, ID } = pdf.context.trailerInfo;
  if (Encrypt) throw new Error('encrypted');
  const ctx = pdf.context;

  // The catalog, asking for actual-size printing; everything else in it unchanged.
  const catalog = ctx.lookup(Root).clone(ctx);
  const vpOld = catalog.lookup(PDFName.of('ViewerPreferences'));
  const vp = vpOld instanceof PDFDict ? vpOld.clone(ctx) : ctx.obj({});
  vp.set(PDFName.of('PrintScaling'), PDFName.of('None'));
  catalog.set(PDFName.of('ViewerPreferences'), vp);
  const objects = [[Root.objectNumber, Root.generationNumber, catalog.toString()]];

  // Numbers for the new objects come after every number the file has used.
  const sizes = [...buffer.toString('latin1').matchAll(/\/Size\s+(\d+)/g)].map(m => Number(m[1]));
  let next = Math.max(ctx.largestObjectNumber + 1, ...sizes);
  if (line) objects.push(...stampObjects(pdf, line, () => next++));
  return writeUpdate(buffer, objects, { Root, Info, ID, prev, size: next });
}

// The objects that add one line of text to the last page: the page itself (same number), the
// font, and two content streams around the old content.
function stampObjects(pdf, { text, x, y, size }, newNum) {
  const { PDFName, PDFDict, PDFArray, PDFRef } = require('pdf-lib');
  const ctx = pdf.context;
  const page = pdf.getPages()[pdf.getPageCount() - 1];
  const fontNum = newNum(), startNum = newNum(), endNum = newNum();

  // The page's resources (its own or inherited), copied, with the stamp's font added.
  const resources = page.node.Resources() ? page.node.Resources().clone(ctx) : ctx.obj({});
  const fonts = resources.lookup(PDFName.of('Font'));
  const fontDict = fonts instanceof PDFDict ? fonts.clone(ctx) : ctx.obj({});
  let fontName = 'PSRelease';
  while (fontDict.has(PDFName.of(fontName))) fontName += 'X';
  fontDict.set(PDFName.of(fontName), PDFRef.of(fontNum));
  resources.set(PDFName.of('Font'), fontDict);

  // The old content wrapped in q … Q, so whatever state it leaves cannot move the new line.
  const old = page.node.get(PDFName.of('Contents'));
  const resolved = old && ctx.lookup(old);
  const contents = resolved instanceof PDFArray ? resolved.asArray() : old ? [old] : [];
  const pageDict = page.node.clone(ctx);
  pageDict.set(PDFName.of('Contents'), ctx.obj([PDFRef.of(startNum), ...contents, PDFRef.of(endNum)]));
  pageDict.set(PDFName.of('Resources'), resources);

  const esc = s => s.replace(/[\\()]/g, m => '\\' + m).replace(/[^\x20-\x7e]/g, '?');
  const startOps = 'q\n';
  const endOps = `Q\nq\nBT\n0 g\n/${fontName} ${size} Tf\n1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm\n(${esc(text)}) Tj\nET\nQ\n`;
  const stream = ops => `<< /Length ${Buffer.byteLength(ops, 'latin1')} >>\nstream\n${ops}endstream`;
  return [
    [page.ref.objectNumber, page.ref.generationNumber, pageDict.toString()],
    [fontNum, 0, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'],
    [startNum, 0, stream(startOps)],
    [endNum, 0, stream(endOps)],
  ];
}

// The original bytes, then the objects, an xref section listing them, and a trailer whose /Prev
// points at the original's xref.
function writeUpdate(buffer, objects, { Root, Info, ID, prev, size }) {
  const parts = [buffer];
  let offset = buffer.length;
  const add = s => { const b = Buffer.from(s, 'latin1'); parts.push(b); offset += b.length; };
  if (buffer[buffer.length - 1] !== 0x0a) add('\n');
  const at = {};
  for (const [num, gen, body] of objects) { at[num] = [offset, gen]; add(`${num} ${gen} obj\n${body}\nendobj\n`); }
  const xrefAt = offset;
  // One subsection per object: their numbers are not contiguous with the page's.
  let xref = 'xref\n';
  for (const num of Object.keys(at).map(Number).sort((a, b) => a - b)) {
    xref += `${num} 1\n${String(at[num][0]).padStart(10, '0')} ${String(at[num][1]).padStart(5, '0')} n \n`;
  }
  const trailer = [`/Size ${size}`, `/Root ${Root}`, Info && `/Info ${Info}`, ID && `/ID ${ID}`, `/Prev ${prev}`].filter(Boolean).join(' ');
  add(`${xref}trailer\n<< ${trailer} >>\nstartxref\n${xrefAt}\n%%EOF\n`);
  return Buffer.concat(parts);
}

// The waybill as it should be printed: already showing a release → unchanged; else with the
// chosen release (by id) stamped on. Either way set to print at actual size. Returns
// { buffer, stamped, found }.
async function prepareWaybill(buffer, releases, chosenId) {
  const pages = await readPages(buffer);
  const found = releases.find(r => foundOn(pages, r));
  if (found) return { buffer: await actualSize(buffer), stamped: false, found };
  const release = releases.find(r => r.id === chosenId) || (releases.length === 1 ? releases[0] : null);
  if (!release) return { buffer: await actualSize(buffer), stamped: false, found: null };
  return { buffer: await stamp(buffer, release), stamped: release, found: null };
}

// For the order window: which of the order's releases each PDF already shows.
async function checkWaybill(buffer, releases) {
  const pages = await readPages(buffer);
  return releases.find(r => foundOn(pages, r)) || null;
}

module.exports = { releasesFor, prepareWaybill, checkWaybill, releaseText };
