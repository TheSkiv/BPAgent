// The CMR (international consignment note), drawn on blank A4 like the one Avilda prints
// (owner, 2026-11-11: "print out the same style CMRs instead of Avilda"). Layout follows the
// office's own Avilda printouts (Y:\Scaner_Agensy\CMR templates.pdf). Positions are written in
// the pixels of that scan (924 × 1306) and converted to PDF points, so the two can be compared
// box by box. Arial (Windows) is embedded for the Lithuanian letters.
//
// One set of rules for the whole sheet (owner, 2026-11-16: "more consistent and generally more
// professional"):
//   - every typed value is SIZE pt, starts PAD px inside its box and sits RISE px above its rule;
//   - a box whose text is too long is set smaller AS A WHOLE (all its lines one size, never under
//     MIN_SIZE); only a line still too long after that is squeezed on its own — nothing ever runs
//     out of its box;
//   - the printed labels are one small size on one leading, and are fitted to their column;
//   - three line weights: W_FRAME (boxes), W_BOX (columns inside a box), W_RULE (writing lines).
// Lines (owner, 2026-11-19: "uneven and messy"):
//   - a box's writing lines are evenly spaced and its last row is the box's own frame — no
//     writing line runs a few px above a frame (that read as a double line);
//   - side-by-side boxes put their writing lines at the same heights (3 and 17);
//   - all lines are solid black (grey was halftoned by laser printers into broken lines) and
//     snapped to a quarter point, so equal lines come out equally thick;
//   - empty lines inside a party's block are closed up; a long address wraps onto the next row
//     instead of shrinking the whole box.
const fs = require('fs');
const { PDFDocument, rgb } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');

const PAGE_W = 595.28, PAGE_H = 841.89;
const S = PAGE_W / 924;
// The whole form sits TOP px lower than the scan's coordinates, as Avilda prints it: the corner
// number then clears the strip at the paper's edge that office printers leave blank (it was
// 10 pt from the edge and did not come out on paper — owner, 2026-11-16).
const TOP = 13;
const X = px => px * S;
const Y = py => PAGE_H - (py + TOP) * S;

const L = 62, R = 868, MID = 468;            // outer edges and the column divider
const INK = rgb(0, 0, 0), GREY = rgb(0.45, 0.45, 0.45), MARK = rgb(0.78, 0.78, 0.78);
const FONT_DIR = process.env.CMR_FONT_DIR || 'C:\\Windows\\Fonts';

const SIZE = 9.5, MIN_SIZE = 7;              // typed values (pt)
const LBL = 5.3, LBL_LEAD = 8.5;             // printed labels: size (pt), line to line (px)
const PAD = 18, RISE = 5, GAP = 8;           // value inset, baseline above its rule, right margin (px)
const W_FRAME = 0.9, W_BOX = 0.6, W_RULE = 0.3;
const SNAP = v => Math.round(v * 4) / 4;      // quarter point

const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim();

async function fonts(pdf) {
  pdf.registerFontkit(fontkit);
  return {
    reg:  await pdf.embedFont(fs.readFileSync(`${FONT_DIR}\\arial.ttf`), { subset: true }),
    bold: await pdf.embedFont(fs.readFileSync(`${FONT_DIR}\\arialbd.ttf`), { subset: true }),
  };
}

function painter(page, f) {
  const line = (x1, y1, x2, y2, w = W_BOX, color = INK) => page.drawLine({ start: { x: SNAP(X(x1)), y: SNAP(Y(y1)) }, end: { x: SNAP(X(x2)), y: SNAP(Y(y2)) }, thickness: w, color });
  const rule = (x1, x2, y) => line(x1, y, x2, y, W_RULE);
  const widthOf = (s, size, bold) => (bold ? f.bold : f.reg).widthOfTextAtSize(s, size);
  // One line of text. maxPx: the room it has — a line longer than that is set smaller to fit.
  const text = (s, x, y, { size = SIZE, bold = false, color = INK, align = 'left', maxPx } = {}) => {
    s = clean(s);
    if (!s) return;
    let width = widthOf(s, size, bold);
    if (maxPx && width > X(maxPx)) { size = size * X(maxPx) / width; width = widthOf(s, size, bold); }
    const x0 = align === 'right' ? X(x) - width : align === 'center' ? X(x) - width / 2 : X(x);
    page.drawText(s, { x: x0, y: Y(y), size, font: bold ? f.bold : f.reg, color });
  };
  // The one size at which all of a box's lines fit their room: [text, maxPx] pairs.
  const fit = (pairs, { size = SIZE, min = MIN_SIZE, bold = false } = {}) => {
    let out = size;
    for (const [s, maxPx] of pairs) {
      const w = widthOf(clean(s), size, bold);
      if (w > X(maxPx)) out = Math.min(out, size * X(maxPx) / w);
    }
    return Math.max(min, out);
  };
  // A box's typed lines, one under the other, all one size.
  const block = (lines, x, ys, maxPx, opts = {}) => {
    const rows = (lines || []).slice(0, ys.length);
    const size = fit(rows.map(s => [s, maxPx]), opts);
    rows.forEach((s, i) => text(s, x, ys[i], { ...opts, size, maxPx }));
  };
  // Two lines of small print (Lithuanian over English), fitted to maxPx as one.
  const pair = (lt, en, x, y, { maxPx, align, size = LBL } = {}) => {
    const sz = maxPx ? fit([[lt, maxPx], [en, maxPx]], { size, min: 3.5 }) : size;
    text(lt, x, y, { size: sz, align });
    text(en, x, y + LBL_LEAD, { size: sz, align });
  };
  // A box label: the big number, then the Lithuanian and English lines in small print.
  // maxPx: the room from x to the next thing on that line.
  const label = (n, lt, en, x, y, maxPx) => {
    let dx = 0;
    if (n) { text(n, x, y + 19, { size: 12, bold: true }); dx = widthOf(String(n), 12, true) / S + 4; }
    pair(lt, en, x + dx, y + 10, { maxPx: maxPx ? maxPx - dx : undefined });
  };
  // Break a line at spaces so that each piece fits maxPx at the given size.
  const wrap = (s, maxPx, size = SIZE) => {
    const out = [];
    let cur = '';
    for (const word of clean(s).split(' ')) {
      const next = cur ? `${cur} ${word}` : word;
      if (cur && widthOf(next, size, false) > X(maxPx)) { out.push(cur); cur = word; } else cur = next;
    }
    if (cur) out.push(cur);
    return out;
  };
  return { line, rule, text, fit, block, pair, label, wrap };
}

// Gross weight as Avilda prints it: two decimals, decimal comma — "15626" → "15626,00".
// Anything that is not a plain number is printed as typed.
function kgText(v) {
  const s = String(v ?? '').trim().replace(/\s+/g, '');
  if (!/^\d+(?:[.,]\d+)?$/.test(s)) return String(v ?? '').trim();
  return Number(s.replace(',', '.')).toFixed(2).replace('.', ',');
}

// data: see sampleData() for the shape. Returns the PDF bytes.
async function buildCmr(data) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`CMR ${data.number || ''}`.trim());
  pdf.setCreator('PortSystem (UAB "BPA")');
  const page = pdf.addPage([PAGE_W, PAGE_H]);
  const f = await fonts(pdf);
  const { line, rule, text, fit, block, pair, label, wrap } = painter(page, f);
  const frame = (x1, y1, x2, y2) => line(x1, y1, x2, y2, W_FRAME);
  const HALF = MID - L - PAD - GAP;            // room for a value in a half-width box
  const TAGGED = L + 74;                       // values after a "Vieta/Place" tag

  // ── Corner number and outer frame ────────────────────────────────────────
  text(data.number, R, 33, { size: 10.5, align: 'right' });
  frame(L, 40, R, 40); frame(L, 40, L, 1215); frame(R, 40, R, 1215); frame(L, 1215, R, 1215);
  frame(MID, 40, MID, 466);

  // ── Box 1: sender ────────────────────────────────────────────────────────
  label('1', 'Siuntėjas (pavadinimas, adresas, šalis)', 'Sender (name, address, country)', L + 6, 40);
  // n rows evenly spaced down to the box's bottom frame; the last row is that frame (not ruled).
  const rowsTo = (bottom, n, pitch = 21) => Array.from({ length: n }, (_, i) => bottom - (n - 1 - i) * pitch);
  const ruled = (ys, x1, x2) => ys.slice(0, -1).forEach(y => rule(x1, x2, y));
  const up = ys => ys.map(y => y - RISE);
  // A party's lines with the empty ones in between closed up.
  const party = a => (a || []).map(clean).filter(Boolean);
  const rows1 = rowsTo(145, 4);
  ruled(rows1, L + 4, MID - 4);
  block(party(data.sender), L + PAD, up(rows1), HALF);
  frame(L, 145, R, 145);

  // ── Title and the convention text ────────────────────────────────────────
  const title = ['TARPTAUTINIS KROVINIŲ TRANSPORTAVIMO', 'VAŽTARAŠTIS', 'INTERNATIONAL CONSIGNMENT NOTE'];
  const titleRoom = 790 - MID - 14;
  const titleSize = fit(title.map(s => [s, titleRoom]), { size: 10, min: 6, bold: true });
  title.forEach((s, i) => text(s, MID + 14, 57 + i * 14.5, { size: titleSize, bold: true }));
  page.drawEllipse({ x: X(830), y: Y(70), xScale: X(28), yScale: X(14), borderColor: INK, borderWidth: 1.4 });
  text('CMR', 830, 75, { size: 9.5, bold: true, align: 'center' });
  const conv = ['Šis pervežimas vykdomas, neatsižvel-', 'giant į kitus susitarimus, pagal Tarptau-', 'tinių krovinių pervežimo sutarčių kon-', 'vencija (CMR)'];
  const convEn = ['This carriage is subject, notwithstan-', 'ding any clause to the contrary, to', 'the Convention on the Contract for', 'the International Carriage of goods', 'by read (CMR)'];
  conv.forEach((s, i) => text(s, MID + 14, 104 + i * 9, { size: 5.8 }));
  convEn.forEach((s, i) => text(s, 680, 104 + i * 9, { size: 5.8 }));

  // ── Box 2: consignee · Box 16: carrier ───────────────────────────────────
  label('2', 'Gavėjas (pavadinimas, adresas, šalis)', 'Consignee (name, address, country)', L + 6, 145);
  const rows2 = rowsTo(255, 4);
  ruled(rows2, L + 4, MID - 4);
  block(party(data.consignee), L + PAD, up(rows2), HALF);
  label('16', 'Vežėjas (pavadinimas, adresas, šalis)', 'Carrier (name, address, country)', MID + 10, 145);
  ruled(rows2, MID + 4, R - 4);
  block(party(data.carrier), MID + PAD, up(rows2), R - MID - PAD - GAP);
  frame(L, 255, R, 255);

  // ── Box 3: place of delivery · Box 17: successive carriers ──────────────
  label('3', 'Krovinio iškrovimo vieta', 'Place of delivery of the goods', L + 6, 255);
  // Place, address, extra: an address too long for its row runs on to the extra row when that is
  // free, so the box keeps the normal size.
  const TAG_ROOM = MID - TAGGED - GAP;
  const placeRows = ({ place, address, extra } = {}) => {
    const a = clean(address);
    if (!clean(extra) && a && fit([[a, TAG_ROOM]], { min: 0 }) < SIZE) {
      const w = wrap(a, TAG_ROOM);
      if (w.length === 2) return [place, w[0], w[1]];
    }
    return [place, address, extra];
  };
  const rows3 = rowsTo(345, 3);
  text('Vieta/Place', L + 4, rows3[0] - RISE, { size: 6.2 });
  text('Šalis/Country', L + 4, rows3[1] - RISE, { size: 6.2 });
  ruled(rows3, L + 4, MID - 4);
  block(placeRows(data.delivery), TAGGED, up(rows3), TAG_ROOM);
  label('17', 'Sekantis vežėjas (pavadinimas, adresas, šalis)', 'Successive carriers (name, address, country)', MID + 10, 255);
  for (const y of rows3) rule(MID + 4, R - 4, y);
  block(data.successive, MID + PAD, up(rows3), R - MID - PAD - GAP);
  frame(L, 345, MID, 345);

  // ── Box 4: place and date of taking over ────────────────────────────────
  label('4', 'Krovinio pakrovimo vieta ir data', 'Place and date of taking over the goods', L + 6, 345);
  const rows4 = rowsTo(430, 3);
  text('Vieta/Place', L + 4, rows4[0] - RISE, { size: 6.2 });
  text('Šalis/Country', L + 4, rows4[1] - RISE, { size: 6.2 });
  text('Data/Date', L + 4, rows4[2] - RISE, { size: 6.2 });
  ruled(rows4, L + 4, MID - 4);
  block([data.loading?.place, data.loading?.address, data.loading?.date], TAGGED, up(rows4), TAG_ROOM);
  frame(L, 430, MID, 430);

  // ── Box 18: carrier's reservations ──────────────────────────────────────
  frame(MID, 372, R, 372);
  label('18', 'Vežėjo sąlygos ir pastabos', 'Carrier\'s reservations and observations', MID + 10, 372);
  const rows18 = rowsTo(466, 3, 20);
  ruled(rows18, MID + 4, R - 4);
  block(data.reservations, MID + PAD, up(rows18), R - MID - PAD - GAP);

  // ── Box 5: documents attached ───────────────────────────────────────────
  label('5', 'Pridedami dokumentai', 'Documents attached', L + 6, 430);
  // One line under the label; a list too long for that (two releases' numbers) is set at the
  // smallest size on up to three short lines beside the label.
  const docs = clean(data.documents), DOCS = L + 170;
  if (fit([[docs, HALF]], { min: 0 }) >= MIN_SIZE) text(docs, L + PAD, 462, { maxPx: HALF });
  else wrap(docs, MID - DOCS - GAP, MIN_SIZE).slice(0, 3).forEach((s, i) => text(s, DOCS, 445 + i * 9, { size: MIN_SIZE, maxPx: MID - DOCS - GAP }));
  frame(L, 466, R, 466);

  // ── Boxes 6–12: the goods ───────────────────────────────────────────────
  const cols = [L, 196, 296, 400, 578, 678, 778, R];
  frame(L, 506, R, 506);
  [['6', 'Ženklai ir numeriai', 'Marks and Nos', L + 6, 196], ['7', 'Vietų skaičius', 'Number of packages', 200, 296],
    ['8', 'Įpakavimo būdas', 'Method of packing', 300, 400], ['9', 'Krovinio pavadinimas*', 'Nature of the goods*', 405, 578],
    ['10', 'Statistinis Nr.', 'Statist. number', 582, 678], ['11', 'Svoris bruto, kg', 'Gross weight in kg', 682, 778],
    ['12', 'Tūris, m³', 'Volume in m³', 782, R]].forEach(([n, lt, en, x, next]) => label(n, lt, en, x, 470, next - x - 5));
  for (const x of cols.slice(4, 7)) line(x, 470, x, 765);
  // The goods are typed on a grid of rows; writing lines are ruled only below the last typed row.
  // First line "40 big bags NPK TRĄŠOS": the count goes under box 6, the kind of goods — and
  // every line after it — starts at one edge under box 7. A line too long for the column runs
  // on to the next row.
  // 13 rows, the last one on the box's bottom frame (765); every row above it is ruled.
  const ROWS = 13, ROW0 = 530, PITCH = (765 - ROW0) / (ROWS - 1), DESC = 200;
  const rowY = i => ROW0 + i * PITCH - RISE;
  const goods = (data.goods || []).map(g => clean(g.text ?? g)).filter(Boolean);
  // A first line that is only a number (a bulk load's release, "282211") is the mark: it goes
  // under box 6 like the bag count, and the description starts beside it.
  const pk = goods[0] && (goods[0].match(/^(\d+\s+big\s+bags?)\s*[-–]?\s*(.*)$/i) || (goods.length > 1 && goods[0].match(/^(\d[\d\-]{3,})()$/)));
  const desc = (pk ? [pk[2], ...goods.slice(1)] : goods).filter(Boolean)
    .flatMap(s => wrap(s, 578 - DESC - GAP)).slice(0, ROWS);
  for (let k = 0; k < ROWS - 1; k++) rule(L + 4, R - 4, ROW0 + k * PITCH);
  // The big grey CMR mark, as on the printed form
  page.drawEllipse({ x: X(468), y: Y(634), xScale: X(132), yScale: X(52), borderColor: MARK, borderWidth: 9 });
  text('CMR', 468, 664, { size: 64, bold: true, color: MARK, align: 'center' });
  // A truck over two releases (owner, 2026-11-27), laid out as the office's Avilda CMR DJ2711-1
  // (GZA184/ID436): per release its number on a row of its own under box 6, then the goods line
  // from the left edge with box 10 and its weight in box 11 on that row; after the last one a
  // dashed line over boxes 6–9 and "VISO :" with the total in box 11.
  const weights = (data.weights || []).filter(w => w && (clean(w.release) || clean(w.kg)));
  if (weights.length) {
    const lines = (pk && !pk[2] ? goods.slice(1) : goods).flatMap(s => wrap(s, 578 - L - PAD - GAP));
    let row = 0;
    for (const w of weights) {
      if (row + 1 + Math.max(1, lines.length) > ROWS - 1) break;
      text(clean(w.release), L + PAD, rowY(row++), { maxPx: 578 - L - PAD - GAP });
      text(data.statNo, 628, rowY(row), { align: 'center', maxPx: 100 - GAP });
      text(kgText(w.kg), 728, rowY(row), { align: 'center', maxPx: 100 - GAP });
      for (const s of lines.length ? lines : ['']) text(s, L + PAD, rowY(row++), { maxPx: 578 - L - PAD - GAP });
    }
    const dashY = ROW0 + (row - 1) * PITCH + 3;
    page.drawLine({ start: { x: X(L + 4), y: Y(dashY) }, end: { x: X(578 - 4), y: Y(dashY) }, thickness: 0.6, color: INK, dashArray: [2.5, 1.5] });
    text('VISO :', 390, rowY(row), { align: 'right', maxPx: 120 });
    text(kgText(data.grossKg), 728, rowY(row), { align: 'center', maxPx: 100 - GAP });
  } else {
    if (pk) text(pk[1], L + PAD, rowY(0), { maxPx: DESC - L - PAD - GAP });
    desc.forEach((s, i) => text(s, DESC, rowY(i), { maxPx: 578 - DESC - GAP }));
    text(data.statNo, 628, rowY(0), { align: 'center', maxPx: 100 - GAP });
    text(kgText(data.grossKg), 728, rowY(0), { align: 'center', maxPx: 100 - GAP });
  }
  text(data.volume, 823, rowY(0), { align: 'center', maxPx: R - 778 - GAP });
  frame(L, 765, R, 765);

  // ── ADR line and box 13: sender's instructions ──────────────────────────
  pair('Klasė', 'Class', L + 4, 771, { size: 5 }); pair('Skaičius', 'Number', 172, 771, { size: 5 });
  pair('Raidė', 'Letter', 280, 771, { size: 5 }); pair('Sutartis', '(ADR)', 412, 771, { size: 5 });
  label('13', 'Siuntėjo nurodymai (muitinės ir kita informacija)', 'Sender\'s instructions (custom\'s and another information)', L + 6, 781);
  const rows13 = [826, 847, 868];
  for (const y of rows13) rule(L + 4, MID - 4, y);
  block(data.instructions, L + PAD, up(rows13), HALF);
  pair('Pareikštoji krovinio vertė', 'Stated value of the goods', L + 4, 881);   // written on the frame (925)

  // ── Box 19: to be paid by ───────────────────────────────────────────────
  frame(MID, 781, R, 781); frame(MID, 781, MID, 925);
  label('19', 'Apmokėjimui:', 'To be paid by:', MID + 8, 781, 568 - MID - 12);
  const HEAD19 = 804, PITCH19 = (925 - HEAD19) / 7;
  rule(MID + 4, R - 4, HEAD19);
  const pay = [['Pervežimo kaina', 'Carriage charges'], ['Nuolaida', 'Deductions'], ['Skirtumas', 'Balance'], ['Priedai', 'Supplem. charges'], ['Papildoma rinkliava', 'Additional charges'], ['Kiti', 'Other'], ['Viso apmokėjimui', 'Total']];
  pay.forEach(([lt, en], i) => {
    const top = HEAD19 + i * PITCH19;
    text(lt, MID + 4, top + 6.5, { size: 5 }); text(en, MID + 4, top + 14, { size: 5 });
    if (i < pay.length - 1) rule(MID + 4, R - 4, top + PITCH19);
  });
  for (const x of [568, 665, 765]) line(x, 781, x, 925);
  pair('Siuntėjas', 'Sender', 616, 790, { align: 'center' });
  pair('Valiuta', 'Currency', 715, 790, { align: 'center' });
  pair('Gavėjas', 'Consignee', 816, 790, { align: 'center' });
  frame(L, 925, R, 925);

  // ── Boxes 14, 15, 20 ────────────────────────────────────────────────────
  label('14', 'Grąžinimas', 'Restitution', L + 6, 925);
  frame(L, 945, R, 945);
  label('15', 'Apmokėjimo sąlygos', 'Instructions as to payment for carriage', L + 6, 945);
  frame(MID, 945, MID, 1008);
  label('20', 'Ypatingos suderintos sąlygos', 'Special agreements', MID + 10, 945);
  block([data.special], MID + PAD, [987 - RISE], R - MID - PAD - GAP);
  rule(L + 4, MID - 4, 987); rule(MID + 4, R - 4, 987);
  frame(L, 1008, R, 1008);

  // ── Boxes 21–24: signatures ─────────────────────────────────────────────
  label('21', 'Surašyta', 'Established in', L + 6, 1010);
  text(data.establishedIn, 172, 1034 - RISE, { maxPx: 315 - 172 });
  pair('Data', 'on', 322, 1018);
  text(data.date, 345, 1034 - RISE, { maxPx: 470 - 345 });
  line(L, 1034, 618, 1034);                    // box 21's values are written on this line
  frame(618, 1008, 618, 1125);
  label('24', 'Krovinys gautas', 'Goods received', 626, 1010);
  pair('Data', 'Date', 780, 1018);
  text('on ______________ 20___', 700, 1048, { size: 6.2 });
  label('22', '', '', L + 6, 1034);
  const arr = (x, y, lt, en) => {
    pair(lt, en, x, y); pair('Išvykimas', 'Departure', x, y + 2 * LBL_LEAD + 2);
    text('_____ val. _____ min.', x + 125, y + LBL_LEAD, { size: LBL });
    text('_____ val. _____ min.', x + 125, y + 3 * LBL_LEAD + 2, { size: LBL });
  };
  arr(L + 4, 1062, 'Atvykimas pakrovimui', 'Arrival for loading');
  arr(626, 1060, 'Atvykimas iškrovimui', 'Arrival for unloading');
  line(320, 1034, 320, 1125);
  label('23', 'Kelionės lapas', '', 326, 1034);
  rule(410, 520, 1047); text('20___', 528, 1046, { size: 6.2 });
  text('Vairuotojų', 345, 1070 - RISE, { size: 6.2 }); text('pavardės', 345, 1084, { size: 6.2 });
  text(data.driver, 405, 1070 - RISE, { maxPx: 612 - 405 });
  rule(398, 612, 1070);
  pair('Siuntėjo parašas ir spaudas', 'Signature and stamp of the sender', L + 4, 1109);
  pair('Vežėjo parašas ir spaudas', 'Signature and stamp of the carrier', 326, 1109);
  pair('Gavėjo parašas ir spaudas', 'Signature and stamp of the consignee', 626, 1109);
  frame(L, 1125, R, 1125);

  // ── Boxes 25–27: vehicle ────────────────────────────────────────────────
  label('25', 'Registracinis nr./Vehicle reg. no.', 'Vilkikas/Tow Puspriek./Semitrailer', L + 6, 1125, 265 - L - 10);
  line(265, 1125, 265, 1215);
  label('26', 'Markė/Type', 'Vilkikas/Tow Puspriek./Semitrailer', 271, 1125, 465 - 271 - 4);
  line(465, 1125, 465, 1215);
  label('27', 'Tarifas', 'už 1 km', 471, 1125, 530 - 471 - 4);
  const tariff = [[530, 'Tarifinis', 'atstumas'], [592, '% už naudojimąsi', 'vilkiku/puspriek.'], [662, 'Zonos', 'koef.'], [728, 'Kiti', 'mokėjimai'], [800, 'VISO', '']];
  tariff.forEach(([x, a, b], i) => { line(x, 1125, x, 1215); pair(a, b, x + 4, 1134.5, { maxPx: (tariff[i + 1]?.[0] || R) - x - 8 }); });
  line(L, 1150, R, 1150);
  text(data.plates, L + PAD, 1173, { maxPx: 265 - L - PAD - GAP });
  text(data.vehicleType, 265 + PAD, 1173, { maxPx: 465 - 265 - PAD - GAP });
  line(L, 1185, R, 1185);

  text('Parengta PortSystem, UAB "BPA"', L, 1232, { size: 6.4, color: GREY });
  return Buffer.from(await pdf.save());
}

module.exports = { buildCmr, kgText };
