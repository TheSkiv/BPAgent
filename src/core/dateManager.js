const path = require('path');

const DATA_DIR = process.env.DATA_DIR || 'C:\\PortSystem\\data';

// Today's LOCAL date as YYYY-MM-DD (Klaipėda time). It was the UTC date until 2026-11-17, so
// PortSystem's day changed at 02:00 local (03:00 in summer) while the mail search starts at local
// midnight: an email from 00:00–02:00 was filed under yesterday and then read again at 02:00 as
// new (MII815 was filed twice on 17.11). orderStore.daysAgo uses the same local date.
function todayString(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

// Returns the full path to today's output file
function todayFilePath() {
  return path.join(DATA_DIR, `${todayString()}_orders.xlsx`);
}

module.exports = { todayString, todayFilePath };
