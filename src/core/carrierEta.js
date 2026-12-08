// The vessel's arrival for a BL.
//  - Owner, 2026-12-08: "check if MSC and Hapag have an API or MCP; if not, teach Playwright".
//    MSC's Track & Trace API needs company onboarding (developerportal.msc.com, request form), and
//    Hapag-Lloyd's needs registration. Neither has an MCP.
//  - Owner, 2026-12-08: "Track this BL" → Playwright opens the carrier's tracking page, pastes the BL
//    and reads the ETA (readEta, in a tab of PortSystem's browser). Only the BL number goes to the
//    carrier's own site. If the site refuses the automated browser (msc.com's firewall answered 403
//    on 2026-12-08), that is reported as it is: PortSystem does not try to get round a site's bot
//    blocking.
//  - MSC also mails an Arrival Notice ("NOTIFICATION OF ARRIVAL", ArrivalNotice_<BL>.pdf) to
//    terminal@bpa.lt with the vessel, voyage and "Estimated Arrival Time". The mail check reads it,
//    with no network call.
const URLS = {
  MSC: bl => `https://www.msc.com/en/track-a-shipment?trackingNumber=${encodeURIComponent(bl)}&trackingMode=0`,
  'Hapag-Lloyd': bl => `https://www.hapag-lloyd.com/en/online-business/track/track-by-booking-solution.html?blno=${encodeURIComponent(bl)}`,
};
const iso = d => { const m = String(d).match(/(\d{2})[./](\d{2})[./](\d{4})/); return m ? `${m[3]}-${m[2]}-${m[1]}` : null; };

// MSC: the page the operator uses, as the operator uses it. Cookie banner → "Reject All"; the BL into
// the box; Enter. The result comes from MSC's TrackingInfo call; the page then shows "BILL OF
// LADING:" with each container's moves. Arrived = "Discharged from Vessel" at Klaipeda; before that
// the page gives the POD ETA.
async function readMsc(page, bl) {
  await page.goto('https://www.msc.com/en/track-a-shipment', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.locator('#onetrust-reject-all-handler').click({ timeout: 10000 }).catch(() => {});
  const box = page.locator('#trackingNumber');
  await box.waitFor({ timeout: 20000 });
  await box.fill(bl);
  const answer = page.waitForResponse(r => /\/api\/feature\/tools\/TrackingInfo/i.test(r.url()), { timeout: 30000 }).catch(() => null);
  await box.press('Enter');
  const r = await answer;
  if (!r) throw new Error('MSC did not answer the search');
  if (r.status() === 403) throw new Error('msc.com refused the automated check (403, its firewall blocks automated browsers) — check the MSC page yourself and type the ETA');
  if (!r.ok()) throw new Error(`MSC answered HTTP ${r.status()}`);
  await page.getByText(/BILL OF LADING:/).first().waitFor({ timeout: 20000 });
  // Open each container's moves ("Latest move" rows each have a toggle).
  await page.evaluate(() => {
    const labels = [...document.querySelectorAll('*')].filter(e => e.children.length === 0 && e.textContent.trim() === 'Latest move');
    for (const l of labels.slice(0, 20)) {
      let p = l.parentElement;
      while (p && !p.querySelector('button')) p = p.parentElement;
      p?.querySelector('button')?.click();
    }
  });
  await page.waitForTimeout(1500);
  const lines = (await page.evaluate(() => document.body.innerText)).split('\n').map(s => s.trim()).filter(Boolean);
  let arrived = null, vessel = null, eta = null;
  lines.forEach((l, i) => {
    if (/Discharged from Vessel/i.test(l) && /klaipeda/i.test(lines.slice(Math.max(0, i - 3), i + 2).join(' '))) {
      const d = iso(lines.slice(Math.max(0, i - 3), i + 1).join(' '));
      if (d && (!arrived || d < arrived)) { arrived = d; vessel = lines[i + 1] || vessel; }
    }
    if (/POD ETA|Estimated Time of Arrival/i.test(l)) { const d = iso(l) || iso(lines[i + 1] || ''); if (d) eta = d; }
  });
  if (!arrived && !eta) throw new Error('MSC page read, but no arrival or ETA on it');
  return { arrived, eta, vessel: vessel && !/^\d/.test(vessel) ? vessel : null };
}

async function readEta(context, carrier, bl) {
  if (carrier !== 'MSC') throw new Error(`${carrier}: reading its page is not built yet — type the ETA`);
  const page = await context.newPage();
  try { return await readMsc(page, bl); }
  finally { await page.close().catch(() => {}); }
}

// Text of an MSC Arrival Notice → { bl, eta: 'YYYY-MM-DD', vessel, voyage, containers: [{ no, kg }] } or null.
function parseArrivalNotice(text) {
  const t = String(text || '');
  if (!/NOTIFICATION OF ARRIVAL/i.test(t)) return null;
  const lines = t.split('\n').map(s => s.trim()).filter(Boolean);
  const from = Math.max(0, lines.findIndex(l => /Estimated Arrival Time/i.test(l)));
  const head = lines.slice(from, from + 15);
  const d = head.map(l => l.match(/^(\d{2})\/(\d{2})\/(\d{4})$/)).find(Boolean);
  const v = head.map(l => l.match(/^((?:MSC|[A-Z]{2,})[A-Z0-9 .-]*?)\s+([A-Z]{2}\d{3}[A-Z])$/)).find(Boolean);
  const bl = (t.match(/\b(MEDU[A-Z0-9]{8})\b/) || [])[1] || null;
  const containers = [];
  lines.forEach((l, i) => {
    if (!/^[A-Z]{4}\d{7}$/.test(l)) return;
    const kg = lines.slice(i + 1, i + 8).map(x => x.match(/^kgs\.\s*([\d,]+)(?:\.\d+)?$/)).find(Boolean);
    containers.push({ no: l, kg: kg ? Number(kg[1].replace(/,/g, '')) : null });
  });
  if (!d) return null;
  return { bl, eta: `${d[3]}-${d[2]}-${d[1]}`, vessel: v ? v[1] : null, voyage: v ? v[2] : null, containers };
}

module.exports = { readEta, parseArrivalNotice, URLS };
