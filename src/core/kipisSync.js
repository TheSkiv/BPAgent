// The desk follows KIPIS's PRK list for the trucks PortSystem has an email for (owner, 2026-11-11;
// trucks "from KIPIS" without an email dropped 2026-11-12) — see server.js "The desk matches KIPIS".
// listed: recentPrks() rows { number, status, transport, plate, plateNorm, created }.
// recordExistingPrk: server.js's helper (records a PRK a person made on an order). Returns what changed.
const orderStore = require('./orderStore');

const PRK_OPEN = /^(ruošiamas|pateiktas|patvirtintas)/i;
const PRK_LOADED = /^(atliktas|u[žz]baigtas)/i;
const PRK_ANNULLED = /^anuliuotas/i;
const PRK_SUBMITTED = /^(pateiktas|patvirtintas)/i;

// The order's PRK is PortSystem's own draft, still Ruošiamas (Rule 7 condition 2: saved by us).
const ourOpenDraft = o => {
  const n = o.docs?.PRK?.number;
  return !!n && /^ruošiamas/i.test(o.docs.PRK.status || '')
    && (o.history || []).some(h => /PRK draft saved/.test(h.detail || '') && (h.detail || '').includes(n));
};

function applyKipisList(listed, { recordExistingPrk }) {
  // Today, yesterday and later days (S64c: a truck for tomorrow filed today is followed too — a PRK
  // only counts for a truck when made on or after the truck's own day, below).
  const days = orderStore.workDays();
  const orders = () => days.flatMap(d => orderStore.listOrders(d));
  const changed = [];
  const superseded = [];   // our draft numbers a colleague's PRK replaced this run
  // A trip of the same plate and day already done with no PRK number on it (the terminal's email
  // confirmed it) owns a finished PRK in the list. Another order of that plate takes a finished PRK
  // only when the list has more of them than such trips (same rule as server.js listedPrkFor).
  // MLL365//RZ815, 2026-11-25: its second trip (LP-155031, 16:06) was closed the next morning as
  // "loaded" on the first trip's Užbaigtas 261125-001360-PRK.
  const belongsToDoneTrip = (o, all) => {
    const day = orderStore.dateOf(o.id) || '';
    const doneBlind = all.filter(x => x.id !== o.id && x.plateNorm === o.plateNorm && orderStore.dateOf(x.id) === day
      && x.state === 'done' && !x.docs?.PRK?.number).length;
    if (!doneBlind) return false;
    const claimed = new Set(all.map(x => x.docs?.PRK?.number).filter(Boolean));
    const finished = listed.filter(d => d.plateNorm && d.plateNorm.includes(o.plateNorm) && d.created >= day
      && PRK_LOADED.test(String(d.status || '').split('\n')[0].trim()) && !claimed.has(d.number));
    return finished.length <= doneBlind;
  };
  for (const doc of listed) {
    if (!/autotransport/i.test(doc.transport || '') || !doc.plateNorm) continue;
    const status = String(doc.status || '').split('\n')[0].trim();
    const all = orders();
    if (all.some(o => o.ourDraft?.number === doc.number)) continue;   // our replaced draft: the sweep deletes it
    // A record that was taken to another day keeps the draft's number but handed the draft on —
    // the order it went to owns it (owner, 2026-11-24: KTU519//FD377's 006341 went Patvirtintas,
    // the cancelled 2026-11-24-022 took the status and tomorrow's 2026-11-25-001 stayed Ruošiamas).
    let own = all.find(o => o.docs?.PRK?.number === doc.number && !orderStore.handedOnDraft(o)) || all.find(o => o.docs?.PRK?.number === doc.number);
    // S78: a duplicate cancelled by hand whose PRK was then submitted hands it to the record left.
    if (own && own.state === 'cancelled' && (PRK_SUBMITTED.test(status) || PRK_LOADED.test(status))) {
      const r = orderStore.handPrkToTwin(own.id, { status });
      if (r.twin) {
        changed.push(`${r.twin.plate}: ${doc.number} (${status}) from the cancelled duplicate ${own.id}${r.draft ? `; our draft ${r.draft} to delete` : ''}`);
        if (r.draft) superseded.push(r.draft);
        own = r.twin;
      }
    }
    if (own) {
      if (own.docs.PRK.status !== status) {
        orderStore.attachDocument(own.id, { type: 'PRK', number: doc.number, status }, { actor: 'kipis', date: orderStore.dateOf(own.id) });
        changed.push(`${own.plate}: ${doc.number} ${status}`);
      }
      // S43 (owner, 2026-11-12: one KIPIS check, not two): what the Pateikti watch did — a draft
      // that was submitted moves on to the dispatch email (Print for bulk).
      if (PRK_SUBMITTED.test(status) && own.state === 'drafted') {
        orderStore.setState(own.id, 'submitted', { actor: 'kipis', detail: `PRK ${doc.number} is ${status} in KIPIS`, date: orderStore.dateOf(own.id) });
        changed.push(`${own.plate}: submitted`);
      }
      // …and a draft of ours annulled in KIPIS cancels its truck (as the watch did).
      if (PRK_ANNULLED.test(status) && ['drafted', 'submitted'].includes(own.state) && own.email?.from !== 'KIPIS') {
        orderStore.setState(own.id, 'cancelled', { actor: 'kipis', detail: `PRK ${doc.number} is ${status} in KIPIS`, date: orderStore.dateOf(own.id) });
        changed.push(`${own.plate}: annulled`);
      }
      if (PRK_LOADED.test(status) && !orderStore.CLOSED_STATES.includes(own.state) && own.state !== 'to_print') {
        orderStore.setState(own.id, 'done', { actor: 'kipis', detail: `PRK ${doc.number} is ${status} in KIPIS — loaded`, date: orderStore.dateOf(own.id) });
        changed.push(`${own.plate}: loaded`);
      }
      if (PRK_ANNULLED.test(status) && own.email?.from === 'KIPIS' && own.state !== 'cancelled') {
        orderStore.setState(own.id, 'cancelled', { actor: 'kipis', detail: `PRK ${doc.number} annulled in KIPIS`, date: orderStore.dateOf(own.id) });
        changed.push(`${own.plate}: annulled`);
      }
      continue;
    }
    // A PRK made by a person for open trucks of ours (repeated bulk emails can leave the same
    // truck open more than once — NND844, LID098, MOU324 on 2026-11-10: all of them close)
    // S41, a truck already done (closed by hand, or by the terminal's copy) that still has our
    // Ruošiamas draft, while a colleague's PRK for it is submitted or loaded: our draft goes too.
    // The truck stays where it is.
    if (PRK_SUBMITTED.test(status) || PRK_LOADED.test(status)) {
      const closed = all.find(o => o.state === 'done' && ourOpenDraft(o) && o.plateNorm && doc.plateNorm.includes(o.plateNorm)
        && doc.created >= (orderStore.dateOf(o.id) || ''));
      if (closed) {
        const draft = closed.docs.PRK.number;
        orderStore.supersedeDraft(closed.id, { number: doc.number, status }, { date: orderStore.dateOf(closed.id) });
        changed.push(`${closed.plate}: done on a colleague's ${doc.number} (${status}); our draft ${draft} to delete`);
        superseded.push(draft);
      }
    }
    const open = all.filter(o => !orderStore.CLOSED_STATES.includes(o.state) && o.plateNorm && doc.plateNorm.includes(o.plateNorm)
      && doc.created >= (orderStore.dateOf(o.id) || '')
      && !(PRK_LOADED.test(status) && belongsToDoneTrip(o, all)));
    if (open.length) {
      // S41 (owner, 2026-11-12): a colleague filed and submitted their own PRK for a truck we had
      // a Ruošiamas draft for. The truck takes their PRK and moves on (Email, or Print for bulk);
      // our draft is deleted by the sweep that follows (RULES.md Rule 7). Loaded already → done below.
      if (PRK_SUBMITTED.test(status) || PRK_LOADED.test(status)) {
        const ours = open.find(ourOpenDraft);
        if (ours) {
          const draft = ours.docs.PRK.number;
          orderStore.supersedeDraft(ours.id, { number: doc.number, status }, { date: orderStore.dateOf(ours.id) });
          if (PRK_SUBMITTED.test(status)) {
            orderStore.setState(ours.id, 'submitted', { actor: 'kipis', detail: `${doc.number} (${status}) — a colleague's PRK; our draft ${draft} goes`, date: orderStore.dateOf(ours.id) });
          }
          changed.push(`${ours.plate}: on a colleague's ${doc.number} (${status}); our draft ${draft} to delete`);
          superseded.push(draft);
          if (PRK_SUBMITTED.test(status)) continue;
        }
      }
      if (PRK_LOADED.test(status)) {
        for (const o of open) {
          orderStore.setState(o.id, 'done', { actor: 'kipis', detail: `loaded on ${doc.number} (${status}) — a PRK made by a person${o.docs?.PRK?.number ? `; our draft ${o.docs.PRK.number} is not needed` : ''}`, date: orderStore.dateOf(o.id), noPrint: true });
          changed.push(`${o.plate}: loaded on ${doc.number}`);
        }
      } else if (PRK_OPEN.test(status)) {
        const first = open.find(o => !o.docs?.PRK?.number && o.state !== 'filing');
        if (first) {
          recordExistingPrk(first, first.plate, `${doc.number} (${status})`);
          changed.push(`${first.plate}: ${doc.number} made by a person`);
        }
      }
      continue;
    }
    // A PRK for a truck PortSystem has no email for is NOT turned into a truck (owner, 2026-11-12:
    // "we don't pull PRKs from KIPIS if we don't have a matching email" — reverses the "from
    // KIPIS" trucks of 2026-11-11, S32).
  }
  return Object.assign(changed, { superseded });
}

module.exports = { applyKipisList, ourOpenDraft, PRK_OPEN, PRK_LOADED, PRK_ANNULLED, PRK_SUBMITTED };
