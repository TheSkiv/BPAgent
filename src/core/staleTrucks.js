// Yesterday's leftovers leave the desk each morning (owner, 2026-11-17). The desk carries
// yesterday's trucks that are not finished (PRK still a draft / waiting for its email, or the
// documents not printed) — but nobody always tells us a truck was cancelled or never came, so they
// lingered. From CLOSE_FROM_HOUR, once a day, those trucks are closed as done, EXCEPT:
//   - the truck was ordered for a later day: its order email (subject or text) names today or a
//     later date;
//   - its gate pass / dispatch email was ordered for a later day: the subject the operator sent
//     names today or a later date (e.g. "LID098/ID448 - AMONIO SULFATAS (palaidas) - 11.17").
// Only PortSystem's own record changes. KIPIS is not touched: an unused PortSystem draft goes with
// the 2-day draft cleanup, as before. A truck that reaches the carried list later in the day (e.g.
// KIPIS reports its PRK) is not closed by this — the run is once per morning.
const orderStore = require('./orderStore');
const { findByMessageId, getEmailData } = require('./emailCache');

const CLOSE_FROM_HOUR = 6;
const AHEAD_DAYS = 10;   // a date further ahead than this is not read as the truck's day

const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// The calendar dates a text names from today up to AHEAD_DAYS ahead (local dates, YYYY-MM-DD).
// Reads 2026-11-17, 17.11.2026, 17.11, 11.17, 11-17, 17/11. A number that only looks like a date
// can at worst keep a truck one more day — never close one.
function datesNamed(text, now = new Date()) {
  const today = ymd(now);
  const last = new Date(now); last.setDate(last.getDate() + AHEAD_DAYS);
  const out = new Set();
  const add = (y, m, d) => {
    for (const year of y ? [y] : [now.getFullYear(), now.getFullYear() + 1]) {
      const dt = new Date(year, m - 1, d);
      if (dt.getFullYear() !== year || dt.getMonth() !== m - 1 || dt.getDate() !== d) continue;
      const s = ymd(dt);
      if (s >= today && s <= ymd(last)) out.add(s);
    }
  };
  const re = /(?<![\d.,:])(\d{1,4})[.\-/](\d{1,2})(?:[.\-/](\d{2,4}))?(?![\d,:])/g;
  for (const m of String(text || '').matchAll(re)) {
    const a = +m[1], b = +m[2], c = m[3] ? +m[3] : 0;
    const year = c ? (c < 100 ? 2000 + c : c) : 0;
    if (m[1].length === 4) { if (m[3]) add(a, b, c); continue; }
    if (m[1].length > 2) continue;
    add(year, b, a);   // day.month
    add(year, a, b);   // month.day
  }
  return [...out];
}

// Why a carried truck stays, or '' when it should close.
function keepReason(o, date, now) {
  const sent = o.dispatchSent?.subject || '';
  const g = datesNamed(sent, now);
  if (g.length) return `gate pass ordered for ${g.join(', ')} ("${sent}")`;
  // The order's own email, and the newest one stored under its plate (a later email about the
  // same truck — e.g. the terminal's reply — replaces the entry under the plate).
  const own = findByMessageId(o.email?.messageId, date) || {};
  const latest = getEmailData(o.plate, date) || {};
  const e = datesNamed([o.email?.subject, own.subject, own.body, latest.subject, latest.body].filter(Boolean).join('\n'), now);
  if (e.length) return `its email names ${e.join(', ')}`;
  return '';
}

// The carried filter of /pipeline (server.js) — keep the two alike.
const isCarried = o => (['drafted', 'submitted'].includes(o.state) && o.docs?.PRK?.number) || o.state === 'to_print';

// dryRun: report only, change nothing.
function closeStaleCarried({ dryRun = false, now = new Date() } = {}) {
  const date = orderStore.daysAgo(1);
  const closed = [], kept = [];
  for (const o of orderStore.listOrders(date).filter(isCarried)) {
    const why = keepReason(o, date, now);
    if (why) { kept.push({ id: o.id, plate: o.plate, why }); continue; }
    closed.push({ id: o.id, plate: o.plate, was: o.state });
    if (!dryRun) {
      orderStore.setState(o.id, 'done', {
        actor: 'system', noPrint: true, date,
        detail: `closed the next morning — still ${o.state} from ${date}, no date ahead in its email or gate pass (done or did not come; no notice)`,
      });
    }
  }
  return { date, closed, kept };
}

let doneFor = '';
function morningTick(now = new Date()) {
  if (now.getHours() < CLOSE_FROM_HOUR || doneFor === ymd(now)) return;
  doneFor = ymd(now);
  const r = closeStaleCarried({ now });
  for (const c of r.closed) console.log(`Morning close: ${c.plate} (${c.id}, was ${c.was}) — not finished yesterday, closed`);
  for (const k of r.kept) console.log(`Morning close: ${k.plate} (${k.id}) kept — ${k.why}`);
}

module.exports = { closeStaleCarried, morningTick, datesNamed, CLOSE_FROM_HOUR };
