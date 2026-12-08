const fs   = require('fs');
const { writeJson } = require('./jsonFile');
const path = require('path');
const { todayString } = require('./dateManager');

// date (YYYY-MM-DD): an earlier day's cache — an order from yesterday keeps its email there.
function cachePath(date) {
  return path.resolve(__dirname, '../../data/email_cache_' + (date || todayString()) + '.json');
}

function loadCache(date) {
  const p = cachePath(date);
  if (!fs.existsSync(p)) return {};
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return {}; }
}

// The plate's entry is the newest email; an earlier one it replaces (the original order, when a
// reply in its thread arrives — KCR198//NL033, 2026-11-19) is kept under "<plate>#<messageId>",
// so findByMessageId still finds each order's own email and nothing about the order is lost.
function saveEmailData(plate, data) {
  const cache = loadCache();
  const prev = cache[plate];
  if (prev && prev.messageId && String(prev.messageId) !== String(data?.messageId)) {
    cache[`${plate}#${prev.messageId}`] = prev;
  }
  cache[plate] = data;
  writeJson(cachePath(), cache);
}

function getEmailData(plate, date) {
  return loadCache(date)[plate] || null;
}

// An order's own email, found by its message id (the store is keyed by plate, so a later email for
// the same truck — an updated order table, a second trip — replaces the entry under its plate).
// Looks in the order's day and the days either side; null when none has it.
function findByMessageId(messageId, date) {
  if (!messageId) return null;
  const day = d => { const x = new Date(`${date}T12:00:00`); x.setDate(x.getDate() + d); return x.toISOString().slice(0, 10); };
  for (const d of date ? [date, day(-1), day(1)] : [undefined]) {
    const hit = Object.values(loadCache(d)).find(e => String(e.messageId) === String(messageId));
    if (hit) return hit;
  }
  // S81 (owner, 2026-12-04, NGH350//GM923: "the Vaztarastis wasn't saved"): a truck whose email
  // gives a later day lives in that day's file (2026-12-07), but its email is stored on the day it
  // came (2026-12-04) — three days off, so its važtaraštis was not found and Print offered a CMR.
  // Any stored day of the last 14 is looked in, newest first.
  let files = [];
  try { files = fs.readdirSync(path.dirname(cachePath())).filter(n => /^email_cache_\d{4}-\d\d-\d\d\.json$/.test(n)).sort().reverse().slice(0, 14); } catch { return null; }
  for (const n of files) {
    const hit = Object.values(loadCache(n.slice(12, 22))).find(e => String(e.messageId) === String(messageId));
    if (hit) return hit;
  }
  return null;
}

module.exports = { saveEmailData, getEmailData, findByMessageId };
