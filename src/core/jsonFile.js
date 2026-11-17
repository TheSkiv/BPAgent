const fs = require('fs');

// The server restarts in a loop (start-portsystem.cmd), so a stop in the middle of a write is
// real. A write goes to a temp file first and replaces the old one in one step; a reader never
// sees half a file.
function writeJson(p, data, space) {
  const text = JSON.stringify(data, null, space);
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, text);
  try {
    fs.renameSync(tmp, p);
  } catch (err) {
    // Windows refuses the rename while another program holds the file open (Excel, antivirus).
    if (err.code !== 'EPERM' && err.code !== 'EBUSY') throw err;
    fs.writeFileSync(p, text);
    fs.rmSync(tmp, { force: true });
  }
}

// A missing file is `fallback`. A file that cannot be read is NOT treated as empty — the next
// save would overwrite a day of orders or the operator's settings with nothing. It is copied
// aside and the error stops the caller.
function readJson(p, fallback) {
  if (!fs.existsSync(p)) return fallback;
  const text = fs.readFileSync(p, 'utf8');
  try {
    return JSON.parse(text);
  } catch (err) {
    if (!copiedAside.has(p)) {
      copiedAside.set(p, `${p}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      fs.copyFileSync(p, copiedAside.get(p));
    }
    throw new Error(`${p} cannot be read (${err.message}) — a copy is at ${copiedAside.get(p)}; nothing was overwritten. Fix or restore the file.`);
  }
}
const copiedAside = new Map();

module.exports = { writeJson, readJson };
