// Keeps session data out of server.log / server.err (SECURITY.md: never log a secret).
// A Playwright request error carries a "Call log" with the request's headers — on 2026-11-12 a
// KIPIS probe timeout wrote the session cookie to server.err that way. Everything the console
// prints goes through scrub() first.

const HEADER = /^(.*?\b(?:set-cookie|cookie|authorization|proxy-authorization|x-csrf-token)\s*:\s*).*$/gim;
const TOKEN  = /\b(JSESSIONID|KEYCLOAK_[A-Z_]+|AUTH_SESSION_ID[A-Z_]*|KC_RESTART|access_token|refresh_token|id_token)(\s*[=:]\s*)[^\s;,&"']+/gi;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g;

function scrub(text) {
  return String(text)
    .replace(HEADER, '$1<removed>')
    .replace(TOKEN, '$1$2<removed>')
    .replace(BEARER, '$1 <removed>');
}

// An error's message without Playwright's call log (the part that can hold headers).
function shortMessage(err) {
  const msg = err && err.message ? err.message : String(err);
  return scrub(msg.split(/\r?\nCall log:/)[0].trim());
}

function scrubArg(arg) {
  if (typeof arg === 'string') return scrub(arg);
  if (arg instanceof Error) {
    const copy = new Error(scrub(arg.message));
    copy.name = arg.name;
    copy.stack = arg.stack ? scrub(arg.stack) : copy.stack;
    return copy;
  }
  return arg;
}

let installed = false;
function install() {
  if (installed) return;
  installed = true;
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level].bind(console);
    console[level] = (...args) => original(...args.map(scrubArg));
  }
}

module.exports = { scrub, shortMessage, install };
