const ExcelJS = require('exceljs');
const { load, HEADER, balanceOf, bagOf, releaseBalances } = require('./helmStock');

// The HELM AG stock report in the layout the office kept by hand: STOCK (one block per vessel /
// B/L / product / packing: ARRVL row, one row per truck, the balance row = arrival − trucks with
// "STOCK" in Loading Date while active, a SUBTOTAL row), Sheet3 (what is in stock now) and Sheet4
// (per release: handed over and left). Formulas carry their computed result, so a reader that does
// not recalculate (the stock server at 192.168.1.146) sees the numbers too.

const dateCell = iso => {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso || null;
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};

const FALLBACK_STYLE = { font: { name: 'Calibri', size: 11 }, alignment: { horizontal: 'center' } };

function applyStyles(row, styles, cols = 19) {
  for (let i = 0; i < cols; i++) {
    const s = styles && styles[i];
    row.getCell(i + 1).style = s && Object.keys(s).length ? JSON.parse(JSON.stringify(s)) : FALLBACK_STYLE;
  }
}

function setDateFormat(row, cols) {
  for (const c of cols) if (row.getCell(c).value instanceof Date) row.getCell(c).numFmt = row.getCell(c).numFmt || 'mm-dd-yy';
}

function stockSheet(wb, l) {
  const ws = wb.addWorksheet('STOCK', { views: [{ state: 'frozen', ySplit: 1 }] });
  l.layout.widths.forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  const head = ws.addRow(HEADER);
  applyStyles(head, l.layout.header, 18);

  // The most recent block's styles stand in for a block added in PortSystem (no Excel origin).
  const lastStyled = kind => [...l.blocks].reverse().find(b => b.style && b.style[kind])?.style[kind];
  const styleFor = (b, kind) => (b.style && b.style[kind]) || lastStyled(kind);

  const balanceRows = [];
  for (const b of l.blocks) {
    const a = b.arrival || {};
    const first = ws.rowCount + 1;
    const arr = ws.addRow([b.vessel, dateCell(b.discharged), b.bl, b.productCode, b.product, b.cd, b.cdNr, b.capacity, a.qtty, a.gross, a.netto, 'ARRVL', a.m, null, null, ...(a.extra || [])]);
    applyStyles(arr, styleFor(b, 'arrival'));
    if (a.m != null && typeof a.m === 'number' && num(a.netto)) {
      arr.getCell(14).value = { formula: `(M${first}/K${first}-1)*100`, result: (a.m / num(a.netto) - 1) * 100 };
      arr.getCell(15).value = { formula: `K${first}-M${first}`, result: num(a.netto) - a.m };
    } else {
      arr.getCell(14).value = a.n ?? null;
      arr.getCell(15).value = a.o ?? null;
    }
    setDateFormat(arr, [2]);

    const bag = bagOf(b.capacity);
    const headerVals = [b.vessel, dateCell(b.discharged), b.bl, b.productCode, b.product, b.cd, b.cdNr, b.capacity];
    const lineStyle = styleFor(b, 'line');
    for (const x of b.lines) {
      const r = ws.rowCount + 1;
      const row = ws.addRow([]);
      applyStyles(row, lineStyle);
      headerVals.forEach((v, i) => { const col = String.fromCharCode(65 + i); row.getCell(i + 1).value = { formula: `${col}${r - 1}`, result: v }; });
      const q = num(x.qtty), g = num(x.gross), n = num(x.netto);
      row.getCell(9).value = x.qtty ?? null;
      if (bag && q && g === q * bag.gross && n === q * bag.net) {
        row.getCell(10).value = { formula: `I${r}*${bag.gross}`, result: g };
        row.getCell(11).value = { formula: `I${r}*${bag.net}`, result: n };
      } else {
        row.getCell(10).value = x.gross ?? null;
        row.getCell(11).value = x.netto ?? null;
      }
      row.getCell(12).value = x.date ? dateCell(x.date) : (x.dateText ?? null);
      [x.plate, x.customer, x.contract, x.consignment, x.whs, x.tipas, x.note].forEach((v, i) => { row.getCell(13 + i).value = v === '' ? null : (v ?? null); });
      setDateFormat(row, [2, 12]);
    }

    if (!b.noBalance) {
      // A block with no truck yet keeps one blank row for its SUM, as the hand-kept sheet does.
      if (!b.lines.length) applyStyles(ws.addRow([]), lineStyle);
      const r = ws.rowCount + 1;
      const bal = balanceOf(b);
      const row = ws.addRow([]);
      applyStyles(row, styleFor(b, 'balance'));
      headerVals.forEach((v, i) => { const col = String.fromCharCode(65 + i); row.getCell(i + 1).value = { formula: `${col}${r - 1}`, result: v }; });
      const range = col => `SUM(${col}${first + 1}:${col}${r - 1})`;
      for (const [i, col, k] of [[9, 'I', 'qtty'], [10, 'J', 'gross'], [11, 'K', 'netto']]) {
        row.getCell(i).value = { formula: b.balanceMode === 'sum' ? range(col) : `${col}${first}-${range(col)}`, result: bal[k] };
      }
      const bl = b.balance || {};
      row.getCell(12).value = bl.active ? 'STOCK' : null;
      row.getCell(13).value = bl.place || null;
      row.getCell(14).value = bl.note ?? null;
      (bl.extra || []).forEach((v, i) => { row.getCell(15 + i).value = v ?? null; });
      setDateFormat(row, [2]);
      if (bl.active) balanceRows.push(bal);
    }

    for (const x of b.trailing || []) {
      const row = ws.addRow([null, null, null, null, null, null, null, null, x.qtty, x.gross, x.netto, x.date ? dateCell(x.date) : x.dateText, x.plate, x.customer, x.contract, x.consignment, x.whs, x.tipas, x.note]);
      applyStyles(row, lineStyle);
      setDateFormat(row, [12]);
    }
  }

  const last = ws.rowCount;
  const total = ws.addRow([]);
  applyStyles(total, l.layout.total);
  const sum = k => balanceRows.reduce((s, x) => s + x[k], 0);
  total.getCell(8).value = 'STOCK';
  total.getCell(9).value  = { formula: `SUBTOTAL(109,I2:I${last})`, result: sum('qtty') };
  total.getCell(10).value = { formula: `SUBTOTAL(109,J2:J${last})`, result: sum('gross') };
  total.getCell(11).value = { formula: `SUBTOTAL(109,K2:K${last})`, result: sum('netto') };
  total.getCell(12).value = 'STOCK';
  ws.autoFilter = `A1:R${last}`;
  return { active: l.blocks.filter(b => b.balance && b.balance.active), totals: { qtty: sum('qtty'), gross: sum('gross'), netto: sum('netto') } };
}

function num(v) {
  return typeof v === 'number' ? v : (parseFloat(String(v ?? '').replace(/,/g, '')) || 0);
}

// Sheet3 — the active balance rows, the same columns the stock server reads.
function currentSheet(wb, active, totals) {
  const ws = wb.addWorksheet('Sheet3');
  [16.9, 10.7, 8.1, 12.6, 23.3, 7.3, 20.6, 14.6, 5.4, 9.9, 9.9, 12.4, 10.7, 12.1, 12, 12, 12, 10].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  ws.addRow(['Laivas', 'Discharged', 'B/L', 'Product code', 'Product Name', 'CD', 'CDNr.', 'Capacity', 'Qtty', 'Gross', 'Netto', 'Loading Date', 'Terminalas', 'Sandėlis', 'Contract No.', 'Consignment', 'WHS', 'Tipas']).font = { bold: true };
  for (const b of active) {
    const bal = balanceOf(b);
    const row = ws.addRow([b.vessel, dateCell(b.discharged), b.bl, b.productCode, b.product, b.cd, b.cdNr, b.capacity, bal.qtty, bal.gross, bal.netto, 'STOCK', b.balance.place || null, b.balance.note ?? 0]);
    setDateFormat(row, [2]);
  }
  ws.addRow([null, null, null, null, null, null, null, 'STOCK', totals.qtty, totals.gross, totals.netto, 'STOCK']);
}

// Sheet4 — per release: buyer, release, product, vessel, handed over, and what is left.
function releaseSheet(wb, l) {
  const ws = wb.addWorksheet('Sheet4');
  [19.1, 8.7, 17.6, 17.3, 9.1, 10.6, 12.1, 12.3].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  ws.addRow(['Gavėjas', 'Release', 'Produktas', 'Laivas', 'Perduota', 'Likutis b.b.', 'Likutis Gross', 'Likutis Netto']).font = { bold: true };
  for (const r of releaseBalances(l)) {
    ws.addRow([r.buyer, /^\d+$/.test(r.release) ? Number(r.release) : r.release, r.product, r.vessel, r.quantityKg, r.leftBB, r.leftGross, r.leftNetto]);
  }
}

async function buildWorkbook() {
  const l = load();
  if (!l) throw new Error('the HELM stock ledger is not imported yet');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'PortSystem';
  wb.calcProperties = { fullCalcOnLoad: true };
  const { active, totals } = stockSheet(wb, l);
  currentSheet(wb, active, totals);
  releaseSheet(wb, l);
  return wb;
}

async function writeBuffer() {
  return (await buildWorkbook()).xlsx.writeBuffer();
}

async function writeFile(file) {
  await (await buildWorkbook()).xlsx.writeFile(file);
}

module.exports = { buildWorkbook, writeBuffer, writeFile };
