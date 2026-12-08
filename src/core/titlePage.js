// The file's Title Page for an incoming truck — "PRAŠYMAS-PERKRAUTI PREKES" to the Klaipėda
// Container Terminal's dispatcher. Recreated from the office's Word template
// (Y:\YARA\YARA\RO-RO ISKROV\AM į SANDELI IS UK - Gordej.doc): same wording, layout and font. The
// Reg.№ and the warehouse № stay blank for the pen, as on the paper.
const fs = require('fs');
const { PDFDocument, rgb } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');

const FONT_DIR = 'C:\\Windows\\Fonts';
const INK = rgb(0, 0, 0);
// The template was measured on a 773 px wide render of the A4 page: k converts its px to points.
const k = 595.28 / 773;
const X = px => px * k;
const Y = px => 841.89 - px * k;

// eu: EU goods have no BDK and no "N" status — the status line is left out (open question, ROADMAP).
async function renderTitlePage({ date, plates, sender, receiver, bdk, eu = false, items = [] }) {
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const f = {
    reg:  await pdf.embedFont(fs.readFileSync(`${FONT_DIR}\\verdana.ttf`), { subset: true }),
    bold: await pdf.embedFont(fs.readFileSync(`${FONT_DIR}\\verdanab.ttf`), { subset: true }),
    ital: await pdf.embedFont(fs.readFileSync(`${FONT_DIR}\\verdanai.ttf`), { subset: true }),
    boit: await pdf.embedFont(fs.readFileSync(`${FONT_DIR}\\verdanaz.ttf`), { subset: true }),
  };
  pdf.setTitle('Title Page');
  const page = pdf.addPage([595.28, 841.89]);
  const SIZE = 9.6;
  // y is the baseline in template px.
  const text = (x, y, s, font = f.reg, size = SIZE) => { if (s) page.drawText(String(s), { x: X(x), y: Y(y), size, font, color: INK }); return f && font.widthOfTextAtSize(String(s || ''), size) / k; };
  const centre = (x1, x2, y, s, font = f.reg, size = SIZE) => {
    let sz = size;
    while (sz > 6 && font.widthOfTextAtSize(String(s), sz) / k > (x2 - x1 - 8)) sz -= 0.3;
    const w = font.widthOfTextAtSize(String(s), sz) / k;
    text(x1 + (x2 - x1 - w) / 2, y, s, font, sz);
  };
  const right = (x2, y, s, font = f.reg, size = SIZE) => text(x2 - 6 - font.widthOfTextAtSize(String(s), size) / k, y, s, font, size);
  const line = (x1, y1, x2, y2, w = 0.6) => page.drawLine({ start: { x: X(x1), y: Y(y1) }, end: { x: X(x2), y: Y(y2) }, thickness: w, color: INK });
  const fmt = n => n == null || n === '' ? '' : String(n);

  text(82, 88, 'Klaipėdos teritorinė muitinė');
  text(510, 88, 'Muitinės pareigūno išvada');
  text(82, 104, 'Malkų įlankos juros uosto postui');
  text(563, 104, 'data, parašas, A.V.');
  text(82, 136, '“Klaipėdos Konteinerių Terminalui”');
  text(505, 136, date, f.bold);
  text(90, 152, 'DISPEČERIUI');
  text(82, 185, 'PRAŠYMAS-PERKRAUTI PREKES', f.bold);
  text(485, 185, 'Reg.№26(LTLU9000)RŽ93____', f.bold);
  text(82, 217, 'Prašau leisti krauti , pagal siuntėjo nurodymą, iš autotransporto į sandėlį:');
  text(82, 247, plates, f.bold, 9);
  text(82, 277, `Krovinio siuntėjas: ${sender}`);
  text(82, 293, `Krovinio gavėjas : ${receiver}`);
  if (!eu) {
    text(82, 333, '„N“- statusas :', f.bold);
    text(225, 333, bdk, f.bold);
  }
  const lead = 'Procedūros vykdytojas: ';
  const w0 = text(82, 373, lead);
  const who = 'UAB”BPA”    Gordej Sebastjanovic';
  text(82 + w0, 373, who, f.ital);
  line(82 + w0, 376, 672, 376, 0.5);
  text(676, 373, 'A.V.');

  // Goods table: header, one row per item, the total.
  const cols = [56, 118, 405, 543, 604, 663, 756];
  const top = 411, rowH = 22, rows = Math.max(items.length, 1);
  const hdrBottom = top + 25, itemsBottom = hdrBottom + rows * rowH, totalBottom = itemsBottom + rowH;
  line(cols[0], top, cols[6], top);
  line(cols[0], hdrBottom, cols[6], hdrBottom);
  for (let r = 1; r < rows; r++) line(cols[0], hdrBottom + r * rowH, cols[6], hdrBottom + r * rowH);
  line(cols[0], itemsBottom, cols[6], itemsBottom);
  line(cols[0], totalBottom, cols[6], totalBottom);
  line(cols[0], top, cols[0], totalBottom);
  [1].forEach(i => line(cols[i], hdrBottom, cols[i], itemsBottom));
  [2, 3].forEach(i => line(cols[i], top, cols[i], itemsBottom));
  [4, 5].forEach(i => line(cols[i], top, cols[i], totalBottom));
  line(cols[6], top, cols[6], totalBottom);
  centre(cols[0], cols[2], top + 17, 'Krovinio pavadinimas');
  centre(cols[2], cols[3], top + 17, 'Iš AM');
  centre(cols[3], cols[4], top + 17, 'Įpakav.');
  centre(cols[4], cols[5], top + 17, 'Vietų');
  centre(cols[5], cols[6], top + 17, 'Svoris kgm');
  let places = 0, kg = 0;
  items.forEach((it, i) => {
    const y = hdrBottom + i * rowH + 15;
    centre(cols[0], cols[1], y, 'TRĄŠOS', f.reg, 8.6);
    centre(cols[1], cols[2], y, it.name || '', f.bold, 8.6);
    centre(cols[2], cols[3], y, plates, f.bold, 8.6);
    centre(cols[3], cols[4], y, it.packing || '', f.reg, 8.6);
    centre(cols[4], cols[5], y, fmt(it.places), f.reg, 8.6);
    centre(cols[5], cols[6], y, fmt(it.gross), f.reg, 8.6);
    places += Number(it.places) || 0;
    kg += Number(it.gross) || 0;
  });
  right(cols[4], itemsBottom + 16, 'VISO:', f.boit);
  centre(cols[4], cols[5], itemsBottom + 16, places ? String(places) : '', f.boit);
  centre(cols[5], cols[6], itemsBottom + 16, kg ? kg.toFixed(2).replace('.', ',') : '', f.boit);

  // Notes to the terminal, then the terminal's own marks.
  const shift = totalBottom - 478;
  const ny = y => y + shift;
  const tw = text(82, ny(528), 'Klaipėdos terminalui:', f.bold);
  line(82, ny(531), 82 + tw, ny(531), 0.6);
  const list = [
    ['1.', ['Iškrovimo metu turi dalyvauti  UAB „BPA“ atstovas mob. tel :', '+37065014204'], f.bold],
    ['2.', ['Visais klausimais susijusiais su pakrova kreiptis tik mob. tel :', '+37065014204'], f.bold],
    ['3.', ['Krovinys turi būti atitinkamai sumarkiruotas, kad galima būtu identifikuoti', 'kiekvieną paletę pagal atvykimo transporto priemonę.'], f.boit],
    ['4.', ['Krovinį krauti i šildomą sandėlį № _______'], f.bold],
  ];
  let y = ny(544);
  for (const [n, ls, font] of list) {
    text(135, y, n, font === f.boit ? f.boit : f.bold);
    ls.forEach((l, i) => text(158, y + i * 15.5, l, font));
    y += ls.length * 15.5 + 0.5;
  }
  text(425, ny(686), '“Klaipėdos Konteinerio Terminalo” atžymos');
  text(430, ny(702), 'Planuojama darbo pradžia');
  const dw = text(430, ny(718), 'Data: ');
  text(430 + dw, ny(718), date, f.bold);
  text(652, ny(718), 'Laikas:');
  text(428, ny(734), 'Dispečerio parašas');
  text(670, ny(734), 'A.V.');

  return Buffer.from(await pdf.save());
}

// A container BL's Title Page — "PRAŠYMAS- PERVEŽTI- PERKRAUTI PREKES", recreated from
// Y:\YARA\YARA\KONTEINERIAI\is kontainerio\Yara Norge\is Kont. su pervezimu BDK Nitrabor 2026-10-12.doc
// (owner, 2026-12-08). One row per container; the warehouse № stays blank for the pen.
async function renderContainerTitlePage({ date, sender, receiver, goods, rows = [] }) {
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const f = {
    reg:  await pdf.embedFont(fs.readFileSync(`${FONT_DIR}\\verdana.ttf`), { subset: true }),
    bold: await pdf.embedFont(fs.readFileSync(`${FONT_DIR}\\verdanab.ttf`), { subset: true }),
    boit: await pdf.embedFont(fs.readFileSync(`${FONT_DIR}\\verdanaz.ttf`), { subset: true }),
  };
  pdf.setTitle('Title Page');
  const page = pdf.addPage([595.28, 841.89]);
  const SIZE = 9.6;
  const text = (x, y, s, font = f.reg, size = SIZE) => { if (s) page.drawText(String(s), { x: X(x), y: Y(y), size, font, color: INK }); return font.widthOfTextAtSize(String(s || ''), size) / k; };
  const centre = (x1, x2, y, s, font = f.reg, size = SIZE) => {
    let sz = size;
    while (sz > 6 && font.widthOfTextAtSize(String(s), sz) / k > (x2 - x1 - 8)) sz -= 0.3;
    text(x1 + (x2 - x1 - font.widthOfTextAtSize(String(s), sz) / k) / 2, y, s, font, sz);
  };
  const line = (x1, y1, x2, y2, w = 0.6) => page.drawLine({ start: { x: X(x1), y: Y(y1) }, end: { x: X(x2), y: Y(y2) }, thickness: w, color: INK });
  const under = (x, y, s, font) => { const w = text(x, y, s, font); line(x, y + 3, x + w, y + 3, 0.5); return w; };
  const kg = n => (Number(n) || 0).toFixed(2).replace('.', ',');

  text(82, 88, 'Klaipėdos teritorinė muitinė');
  text(545, 88, 'Muitinės pareigūno išvada');
  text(82, 104, 'Malkų įlankos juros uosto postui');
  text(573, 104, 'data, parašas, A.V.');
  text(82, 120, '“Klaipėdos Konteinerių Terminalui”');
  text(588, 120, date, f.bold);
  text(82, 136, 'DISPEČERIUI');
  text(82, 152, 'PRAŠYMAS- PERVEŽTI- PERKRAUTI PREKES', f.bold);
  text(530, 152, 'Reg.№ 26(LTLU9000)-RŽ-93-', f.bold);
  const w1 = text(82, 185, 'Prašau leisti krauti , pagal siuntėjo nurodymą,  iš konteinerio į sandėli ');
  text(82 + w1, 185, '№ _______:', f.bold);
  under(82, 201, 'Krovinį krauti įš konteinerio, nenuimant jo nuo platformos.', f.bold);
  text(82, 217, `Krovinio siuntėjas: ${sender}`);
  text(82, 233, `Krovinio gavėjas : ${receiver}`);
  const w2 = text(82, 249, 'Krovinys atvyko konteinerio: ');
  // Every container of the BL: wrapped onto as many lines as it needs; the rest moves down.
  const listLines = [''];
  rows.map(r => r.container).forEach((no, i, all) => {
    const piece = no + (i < all.length - 1 ? ', ' : '');
    const cur = listLines[listLines.length - 1];
    if (cur && f.bold.widthOfTextAtSize(cur + piece.trimEnd(), 11) / k > 756 - 82 - w2) listLines.push(piece);
    else listLines[listLines.length - 1] = cur + piece;
  });
  listLines.forEach((l, i) => text(82 + w2, 249 + i * 16, l.trimEnd(), f.bold, 11));
  const dy = (listLines.length - 1) * 16;
  text(82, 265 + dy, 'N status- BDK', f.bold);
  const w3 = text(82, 289 + dy, 'Muitinės procedūros vykdytojas:  ');
  under(82 + w3, 289 + dy, 'UAB”BPA”', f.bold);

  // Goods table: header, one row per container, the total.
  const cols = [84, 175, 488, 668, 742, 810, 920].map(x => x * 773 / 950);   // measured on the 950 px render
  // Rows shrink (42 → 22) when many containers would push the notes off the page.
  const top = 308 + dy, hdrH = 28, n = Math.max(rows.length, 1);
  const rowH = Math.max(22, Math.min(42, Math.floor((800 - 18 - top - hdrH) / n)));
  const hdrBottom = top + hdrH, itemsBottom = hdrBottom + n * rowH, totalBottom = itemsBottom + 18;
  [top, hdrBottom, ...rows.map((_, i) => hdrBottom + (i + 1) * rowH), totalBottom].forEach(y => line(cols[0], y, cols[6], y));
  line(cols[0], top, cols[0], totalBottom);
  line(cols[1], hdrBottom, cols[1], itemsBottom);
  [2, 3].forEach(i => line(cols[i], top, cols[i], itemsBottom));
  [4, 5, 6].forEach(i => line(cols[i], top, cols[i], totalBottom));
  text(cols[0] + 6, top + 18, 'Krovinio pavadinimas');
  text(cols[2] + 6, top + 18, 'Konteineris');
  text(cols[3] + 6, top + 18, 'Įpakav.');
  text(cols[4] + 6, top + 18, 'Vietų');
  text(cols[5] + 6, top + 18, 'Svoris kgm');
  let places = 0, total = 0;
  rows.forEach((r, i) => {
    const y = hdrBottom + i * rowH, tall = rowH >= 40, mid = y + Math.round(rowH / 2) + 4;
    centre(cols[0], cols[1], tall ? y + 25 : mid, 'TRĄŠOS');
    text(cols[1] + 6, tall ? y + 18 : mid, goods, f.bold);
    centre(cols[2], cols[3], tall ? y + 20 : mid, r.container + (!tall && r.ref ? ` ${r.ref}` : ''), f.bold, tall ? 11 : 9.6);
    if (tall && r.ref) centre(cols[2], cols[3], y + 33, r.ref, f.bold, 7.5);
    centre(cols[3], cols[4], tall ? y + 25 : mid, 'Paletės');
    centre(cols[4], cols[5], tall ? y + 25 : mid, r.places ?? '');
    centre(cols[5], cols[6], tall ? y + 25 : mid, r.gross ? kg(r.gross) : '');
    places += Number(r.places) || 0; total += Number(r.gross) || 0;
  });
  const vw = f.boit.widthOfTextAtSize('VISO:', SIZE) / k;
  text(cols[4] - vw - 6, totalBottom - 4, 'VISO:', f.boit);
  centre(cols[4], cols[5], totalBottom - 4, String(places || ''), f.boit);
  centre(cols[5], cols[6], totalBottom - 4, total ? kg(total) : '', f.boit);

  let y = totalBottom + 50;
  under(82, y, 'Klaipėdos terminalui:', f.bold);
  const notes = [
    ['Iškrovimo metu turi dalyvauti  UAB „BPA“ atstovas mob. tel : +370-686-64575', f.bold],
    ['Visais klausimais susijusiais su pakrova kreiptis tik mob. tel : +370-686-64575', f.bold],
    ['Krovinį krauti įš konteinerio, nenuimant jo nuo platformos.', f.bold, true],
    ['Krovinys turi būti atitinkamai sumarkiruotas, kad galima būtu identifikuoti|kiekvieną paletę pagal atvykimo transporto priemonę', f.boit],
  ];
  y += 16;
  notes.forEach(([s, font, ul], i) => {
    text(110, y, `${i + 1}.`, f.bold);
    s.split('|').forEach((part, j) => { ul ? under(130, y + j * 15, part, font) : text(130, y + j * 15, part, font); });
    y += s.split('|').length * 15;
  });
  y += 45;
  text(455, y, '“Klaipėdos Konteinerio Terminalo” atžymos');
  text(460, y + 15, 'Planuojama darbo pradžia');
  const dw = text(460, y + 30, 'Data: ');
  text(460 + dw, y + 30, date, f.bold);
  text(640, y + 30, 'Laikas:');
  text(452, y + 45, 'Dispečerio parašas');
  text(640, y + 45, 'A.V.');
  return Buffer.from(await pdf.save());
}

module.exports = { renderTitlePage, renderContainerTitlePage };
