// What a PRK's own PDF says about the load: total gross weight, the lot(s) it loads from, the
// vessel(s) and the customs document(s). Read for a PRK a person filed by hand (owner, 2026-11-30:
// DBG222//TU222 went done on a colleague's 261130-001406-PRK and its weight was never recorded).
// Read-only: the PDF is the one PortSystem already fetches for printing (memory only, D10).
//
// The layout (KIPIS "PRAŠYMAS KROVAI / LOADING ORDER"), as pdf-parse gives it:
//   Bendras krovinių svoris Bruto, kg / Gross (total, kg):
//   23840
//   Siuntos numeris / Consingment No: 260723-001483-L
//   Atgabenta / Arrived by: 2026-07-25 18:24, laivas ADAROSE
//   Muitinės dokumentas:
//   26LTLU900036A764R3 /
// Returns { grossKg, lots, vessels, customsDocs } — grossKg null when the total is not found.

const kg = s => {
  const n = Number(String(s || '').replace(/[\s ]/g, '').replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
};
const uniq = a => [...new Set(a.filter(Boolean))];

function factsFromText(text) {
  const t = String(text || '');
  const total = t.match(/Bendras\s+krovini[uų]\s+svoris\s+Bruto[^\n]*\n\s*([\d\s .,]+?)\s*\n/i);
  return {
    grossKg: total ? kg(total[1]) : null,
    lots: uniq([...t.matchAll(/Siuntos\s+numeris[^:\n]*:\s*(\d{6}-\d{6}-L)\b/gi)].map(m => m[1])),
    vessels: uniq([...t.matchAll(/,\s*laivas\s+([^\n]+)/gi)].map(m => m[1].trim().toUpperCase())),
    customsDocs: uniq([...t.matchAll(/Muitin[eė]s\s+dokumentas:\s*\n?\s*(\d{2}LT[A-Z0-9]{10,})/gi)].map(m => m[1])),
  };
}

async function factsFromPdf(buffer) {
  const { PDFParse } = require('pdf-parse');
  const { text } = await new PDFParse({ data: buffer }).getText();
  return factsFromText(text);
}

module.exports = { factsFromText, factsFromPdf };
