// The HELM stock report's Loading Date is the day the truck's CMR went to Helm (owner, 2026-11-24:
// "the logs [must] be changed according to the date of the sent CMR. We send CMRs usually from
// 17:00–20:00 according to release numbers. Each release has a batch of CMRs sent.").
//
// Each evening terminal@bpa.lt answers the release thread — subject "RE: Release 273870", one PDF
// "273870.pdf" (scans, one page per truck), text "Attached please find CMR(s) for N truck(s).
// Release-Nr: 273870, left to discharge 2,413.500 MT." — and keeps a copy in its own INBOX. The
// hand-kept report dates every truck by that email: checked against all 16 batches of 10.11–23.11
// (e.g. 10.11 release 256589: 14 trucks in the email, 14 Linas Agro lines dated 10.11).
//
// PortSystem writes a Helm truck's line when the truck is marked Done, dated that day. That date is
// provisional: when the release's batch email is found, the line is re-dated to the day the email
// was sent. The PDFs are scans with no text, so the trucks are matched by release and count: the N
// oldest lines of that release, written before the email and not yet in a batch. A line whose date
// the operator set by hand keeps it (but still counts as sent).
//
// Only our own mailbox's copies of our own emails are read; nothing leaves the PC.
const helmStock = require('./helmStock');

const LOOKBACK_DAYS = 14;
const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const ourAddress = () => String(process.env.IMAP_USER || 'terminal@bpa.lt').trim().toLowerCase();

// { release, trucks, sentAt, date } from a batch email, or null when it is not one.
// email: { subject, from, date, body, attachments: [{ filename }] }
function parseBatch(email) {
  const subj = String(email.subject || '');
  const m = subj.match(/^\s*(?:(?:RE|FW|FWD|AW)\s*:\s*)*release\s+(\d{5,7})\s*$/i);
  if (!m) return null;
  const from = (String(email.from || '').match(/<([^>]+)>/) || [, email.from || ''])[1].trim().toLowerCase();
  if (from !== ourAddress()) return null;
  const text = String(email.body || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  // Only this email's own text — the quoted thread below it repeats earlier batches.
  const own = text.split(/\bFrom:\s/)[0];
  const count = own.match(/CMRs?\s+for\s+(\d+)\s+trucks?/i);
  const nr = own.match(/Release-?\s*Nr\.?:\s*(\d{5,7})/i);
  if (!count || (nr && nr[1] !== m[1])) return null;
  if (!(email.attachments || []).some(a => new RegExp(`^${m[1]}\\.pdf$`, 'i').test(String(a.filename || '')))) return null;
  const sentAt = new Date(email.date);
  if (isNaN(sentAt)) return null;
  return { release: m[1], trucks: Number(count[1]), sentAt: sentAt.toISOString(), date: ymd(sentAt) };
}

// Applies one batch to the ledger (already loaded). Returns what it did.
function applyBatch(l, batch, key) {
  l.cmrBatches = l.cmrBatches || {};
  if (l.cmrBatches[key]) return null;
  const lines = [];
  for (const b of l.blocks) for (const x of b.lines) {
    if (x.source !== 'done' || x.cmr) continue;
    if (String(x.contract ?? '').trim() !== batch.release) continue;
    if ((x.addedAt || '') > batch.sentAt) continue;
    lines.push(x);
  }
  lines.sort((a, b) => String(a.addedAt || '').localeCompare(String(b.addedAt || '')));
  const taken = lines.slice(0, batch.trucks);
  const moved = [];
  for (const x of taken) {
    x.cmr = { sent: batch.date, release: batch.release, batch: key };
    if (x.dateManual || x.date === batch.date) continue;
    x.doneDate = x.doneDate || x.date;
    moved.push(`${x.plate} ${x.date} → ${batch.date}`);
    x.date = batch.date;
    x.dateText = null;
  }
  l.cmrBatches[key] = { ...batch, matched: taken.map(x => x.orderId || x.id), short: batch.trucks - taken.length, at: new Date().toISOString() };
  return { ...batch, matched: taken.length, moved };
}

// Applies parsed batches (oldest first) and saves once. emails: [{ key, ...email }]
function applyEmails(emails) {
  const l = helmStock.load();
  if (!l) return [];
  const out = [];
  const batches = emails.map(e => ({ key: e.key, b: parseBatch(e) })).filter(x => x.b)
    .sort((a, b) => a.b.sentAt.localeCompare(b.b.sentAt));
  for (const { key, b } of batches) {
    const r = applyBatch(l, b, key);
    if (!r) continue;
    out.push(r);
    console.log(`CMR batch: release ${r.release}, ${r.trucks} truck(s) sent ${r.date} — ${r.matched} line(s) matched${r.moved.length ? `; re-dated: ${r.moved.join(', ')}` : ''}${r.matched < r.trucks ? ` (${r.trucks - r.matched} not in PortSystem's lines)` : ''}`);
  }
  if (out.length) helmStock.save(l);
  return out;
}

// Reads the batch emails of the last LOOKBACK_DAYS that are not applied yet and applies them.
// Cheap when there is nothing new: one IMAP search, envelopes only.
let running = null;
function scan() {
  if (running) return running;
  running = (async () => {
    const { withClient, isAuthorized } = require('./imapMail');
    if (!isAuthorized()) return [];
    const l = helmStock.load();
    if (!l) return [];
    const done = new Set(Object.keys(l.cmrBatches || {}));
    const since = new Date(); since.setHours(0, 0, 0, 0); since.setDate(since.getDate() - LOOKBACK_DAYS);
    const { simpleParser } = require('mailparser');
    const emails = await withClient(async client => {
      await client.mailboxOpen('INBOX', { readOnly: true });
      const uids = await client.search({ since, subject: 'release', from: ourAddress() }, { uid: true });
      if (!uids || !uids.length) return [];
      const want = [];
      for await (const m of client.fetch(uids, { envelope: true }, { uid: true })) {
        const key = m.envelope?.messageId || `uid:${m.uid}`;
        if (!done.has(key) && /release\s+\d/i.test(m.envelope?.subject || '')) want.push({ uid: m.uid, key });
      }
      const out = [];
      for (const w of want) {
        const msg = await client.fetchOne(String(w.uid), { source: true }, { uid: true });
        if (!msg?.source) continue;
        const p = await simpleParser(msg.source);
        out.push({ key: w.key, subject: p.subject || '', from: p.from?.text || '', date: p.date, body: p.text || p.html || '',
          attachments: (p.attachments || []).map(a => ({ filename: a.filename || '' })) });
      }
      return out;
    });
    return applyEmails(emails);
  })().catch(err => { console.warn(`CMR batch scan failed: ${err.message}`); return []; })
    .finally(() => { running = null; });
  return running;
}

module.exports = { parseBatch, applyBatch, applyEmails, scan, LOOKBACK_DAYS };
