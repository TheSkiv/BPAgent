// Yesterday's unfinished trucks (owner, 2026-11-17, changed 2026-11-20). Nobody always tells us a
// truck was cancelled or never came, so yesterday's trucks are not mixed into today's desk — but
// they are not closed either: a truck announced yesterday can still call today (MPF877//DJ699,
// 20.11: closed at 06:00 by the first version of this, then called). So:
//   - carried: still on today's desk, as before — a truck with a PRK (draft / waiting for its
//     email) or to print, AND ordered for today or later: its order email (subject or text, or
//     the newest email stored under its plate) or its gate-pass subject names today or a later
//     date (e.g. "LID098/ID448 - AMONIO SULFATAS (palaidas) - 11.17");
//   - leftover: every other open truck from yesterday — the dashboard's "From yesterday" tab,
//     with its buttons working. One without a PRK can be taken to today (it then goes through
//     today's intake, like a truck held for its day).
// Nothing is closed and KIPIS is never touched: an unused PortSystem draft goes with the 2-day
// draft cleanup, as before.
const orderStore = require('./orderStore');
const { findByMessageId, getEmailData } = require('./emailCache');

const AHEAD_DAYS = 10;   // a date further ahead than this is not read as the truck's day

const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// The calendar dates a text names from today up to AHEAD_DAYS ahead (local dates, YYYY-MM-DD).
// Reads 2026-11-17, 17.11.2026, 17.11, 11.17, 11-17, 17/11. A number that only looks like a date
// can at worst keep a truck on today's desk — never hide one.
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

// Why a truck of yesterday is for today, or '' when nothing says so.
function forTodayReason(o, date, now) {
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

// The trucks /pipeline carried on today's desk before 2026-11-17 — the states that have a PRK
// or wait to print.
const isCarried = o => (['drafted', 'submitted'].includes(o.state) && o.docs?.PRK?.number) || o.state === 'to_print';

// Yesterday's open trucks, split: { date, carried: [...], leftover: [...] }.
// "Yesterday" is every day back to the last working day (Friday's trucks on a Monday).
function splitYesterday(now = new Date()) {
  const days = orderStore.previousDays();
  const date = days[days.length - 1];
  const carried = [], leftover = [];
  for (const day of days) for (const o of orderStore.listOrders(day)) {
    if (orderStore.CLOSED_STATES.includes(o.state)) continue;
    const why = isCarried(o) ? forTodayReason(o, day, now) : '';
    if (why) carried.push({ ...o, forToday: why });
    else leftover.push(o);
  }
  return { date, carried, leftover };
}

module.exports = { splitYesterday, datesNamed, isCarried };
