// Record mode for building new KIPIS automations (RULES.md Rule 5). The operator types a workflow
// name and adds the KIPIS documents it goes through (PTA, PRK, PVZ, …); while a recording runs,
// every click, field change and page the KIPIS window shows is kept under the current document —
// by the operator or the automation — with a suggested stable selector and a field map of each
// new page. Only KIPIS is recorded: the email parts of a workflow are described to Claude Code.
// Saved under data/recordings/ (customer data: stays on this PC, never sent anywhere).
//
// Nothing is kept outside a recording. Password fields and every value typed on the KIPIS login
// realm are never stored.

const fs   = require('fs');
const path = require('path');

const DIR = path.resolve(__dirname, '../data/recordings');
const HUMAN_ONLY = /\b(pateikti|anuliuoti)\b/i;

// Runs inside the browser. Must be self-contained — it is serialised to the page.
function recorderScript() {
  if (document.__kipisRecorder || location.protocol === 'about:') return;
  document.__kipisRecorder = true;

  const send = ev => {
    try {
      if (typeof window.__kipisRecord !== 'function') return;
      let by = 'you';
      try { if (window.sessionStorage.getItem('__kipisAutomation') === '1') by = 'auto'; } catch { /* unknown */ }
      window.__kipisRecord({ ...ev, by, title: document.title });
    } catch { /* recording must never break the page */ }
  };
  const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const isGenerated = seg => /^_?id\d+$/i.test(seg) || /^j_id/i.test(seg);
  const secret = el => el.type === 'password' || /\/auth\/realms\//.test(location.pathname)
    || /one-time-code|password/i.test(el.getAttribute('autocomplete') || '');

  function labelOf(el) {
    try { if (el.labels && el.labels[0]) return clip(el.labels[0].innerText, 80); } catch { /* none */ }
    const aria = el.getAttribute('aria-label') || el.getAttribute('title');
    if (aria) return clip(aria, 80);
    const td = el.closest('td');
    const control = /^(SELECT|TEXTAREA)$/.test(el.tagName) || (el.tagName === 'INPUT' && !/^(submit|button|image|reset)$/.test(el.type));
    if (control && td && td.previousElementSibling) {
      const t = clip(td.previousElementSibling.innerText, 80);
      if (t) return t;
    }
    return clip(el.getAttribute('placeholder'), 80);
  }
  function ownText(el) {
    if (el.tagName === 'INPUT') return /^(submit|button|reset)$/.test(el.type) ? clip(el.value, 80) : '';
    if (/^(SELECT|TEXTAREA)$/.test(el.tagName)) return '';
    return clip(el.innerText || el.textContent, 80);
  }
  function selectorFor(el, text) {
    const tail = v => v.split(':').pop();
    const id = el.id || '';
    if (id && !isGenerated(tail(id))) return id.includes(':') ? `[id$=":${tail(id)}"]` : `#${id}`;
    const name = el.getAttribute('name') || '';
    if (name && !isGenerated(tail(name))) return name.includes(':') ? `[name$=":${tail(name)}"]` : `[name="${name}"]`;
    if (el.tagName === 'INPUT' && /^(submit|button)$/.test(el.type) && el.value) return `input[type=${el.type}][value="${el.value}"]`;
    if (text) return `text="${text}"`;
    const label = labelOf(el);
    return label ? `label: ${label}` : el.tagName.toLowerCase();
  }
  function describe(el) {
    const text = ownText(el);
    const tr = el.closest('tr');
    const dataRow = tr && tr.cells.length >= 3 && !tr.querySelector('table');
    const selector = selectorFor(el, text);
    let matches = 0;
    if (!/^(text=|label: )/.test(selector)) { try { matches = document.querySelectorAll(selector).length; } catch { /* not CSS */ } }
    return {
      tag: el.tagName.toLowerCase(), type: el.type || '', id: el.id || '', name: el.getAttribute('name') || '',
      label: labelOf(el), text, selector, ...(matches > 1 ? { matches } : {}),
      row: dataRow ? clip(tr.innerText, 160) : '',
    };
  }
  const visible = el => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);

  document.addEventListener('click', e => {
    const t = e.target;
    if (!t || !t.closest) return;
    const el = t.closest('a, button, input, select, textarea, option, label, [role=button], [onclick], td, th');
    if (!el || /^(SELECT|TEXTAREA|OPTION)$/.test(el.tagName)) return;
    if (el.tagName === 'INPUT' && !/^(submit|button|image|reset)$/.test(el.type)) return;
    send({ kind: 'click', el: describe(el) });
  }, true);

  document.addEventListener('change', e => {
    const el = e.target;
    if (!el || !/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) return;
    let value;
    if (el.type === 'checkbox' || el.type === 'radio') value = el.checked ? 'checked' : 'unchecked';
    else if (secret(el)) value = '(not recorded)';
    else if (el.tagName === 'SELECT') value = clip(el.options[el.selectedIndex] && el.options[el.selectedIndex].text, 120);
    else value = String(el.value || '').slice(0, 500);
    send({ kind: el.type === 'checkbox' || el.type === 'radio' ? 'check' : el.tagName === 'SELECT' ? 'select' : 'fill', el: describe(el), value });
  }, true);

  document.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || !e.target || e.target.tagName !== 'INPUT') return;
    send({ kind: 'press', key: 'Enter', el: describe(e.target) });
  }, true);

  const mapPage = () => {
    const fields = [...document.querySelectorAll('input, select, textarea, button')]
      .filter(el => el.type !== 'hidden' && visible(el))
      .slice(0, 400)
      .map(el => {
        const d = describe(el);
        let value = '';
        if (el.tagName === 'SELECT') value = [...el.options].map(o => clip(o.text, 60)).slice(0, 30).join(' | ');
        else if (el.type === 'checkbox' || el.type === 'radio') value = el.checked ? 'checked' : '';
        else if (/^(submit|button)$/.test(el.type) || el.tagName === 'BUTTON') value = d.text;
        delete d.row;
        return { ...d, value };
      });
    send({ kind: 'page', url: location.href.split('?')[0], fields });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mapPage, { once: true });
  else mapPage();
}

// ── Recordings: a workflow name typed by the operator, and the KIPIS documents it goes through
// (PTA, PRK, PVZ, …), added as they come. Every step is kept under the current document.
let current = null;
let saveTimer = null;

function fileFor(id, ext) { return path.join(DIR, `${id}.${ext}`); }

function save() {
  if (!current) return;
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(fileFor(current.id, 'json'), JSON.stringify(current, null, 1));
}
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 1000);
}

function addStep(step) {
  current.steps.push({ n: current.steps.length + 1, at: new Date().toISOString(), doc: current.doc, ...step });
  saveSoon();
}

// Bound into every KIPIS page as window.__kipisRecord (context.exposeBinding).
function onBinding(source, ev) {
  if (!current || !ev || typeof ev !== 'object') return;
  const frameUrl = (() => { try { return source.frame.url().split('?')[0]; } catch { return ''; } })();
  if (ev.kind === 'page') {
    const sig = `${ev.url}|${ev.title}|${(ev.fields || []).map(f => f.selector).join(',')}`;
    let key = current.pageKeys[sig];
    if (!key) {
      key = `P${Object.keys(current.pages).length + 1}`;
      current.pageKeys[sig] = key;
      current.pages[key] = { url: ev.url, title: ev.title, fields: ev.fields || [] };
    }
    addStep({ kind: 'page', by: ev.by, page: key, url: ev.url, title: ev.title });
    return;
  }
  const el = ev.el || {};
  const humanOnly = HUMAN_ONLY.test(`${el.text} ${el.label}`);
  addStep({ kind: ev.kind, by: ev.by, title: ev.title, url: frameUrl, el, value: ev.value, key: ev.key, ...(humanOnly ? { humanOnly: true } : {}) });
}

const cleanText = (s, n) => String(s || '').replace(/[^\p{L}\p{N} _./()-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, n);
const slug = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

function start({ name, doc } = {}) {
  if (current) throw new Error('A recording is already running — stop it first.');
  const title = cleanText(name, 80);
  if (!title) throw new Error('Type the workflow name first.');
  const at = new Date();
  const id = `${at.toISOString().slice(0, 19).replace(/:/g, '-')}_${slug(title) || 'workflow'}`;
  current = { id, name: title, docs: [], doc: -1, startedAt: at.toISOString(), stoppedAt: null, steps: [], pages: {}, pageKeys: {} };
  if (cleanText(doc, 30)) addDoc(doc);
  save();
  return summary(current);
}

function addDoc(type) {
  if (!current) throw new Error('No recording is running.');
  const t = cleanText(type, 30).toUpperCase();
  if (!t) throw new Error('Type the document type (PRK, PVZ, …).');
  current.docs.push(t);
  current.doc = current.docs.length - 1;
  addStep({ kind: 'document', by: 'you', value: t });
}

function setDoc(i) {
  if (!current) throw new Error('No recording is running.');
  const n = Number(i);
  if (!Number.isInteger(n) || n < 0 || n >= current.docs.length) throw new Error('No such document.');
  current.doc = n;
  addStep({ kind: 'document', by: 'you', value: current.docs[n] });
}

function stop() {
  if (!current) throw new Error('No recording is running.');
  current.stoppedAt = new Date().toISOString();
  clearTimeout(saveTimer);
  save();
  fs.writeFileSync(fileFor(current.id, 'md'), toMarkdown(current));
  const done = summary(current);
  current = null;
  return done;
}

function note(text) {
  if (!current) throw new Error('No recording is running.');
  const t = String(text || '').trim().slice(0, 2000);
  if (!t) throw new Error('The note is empty.');
  addStep({ kind: 'note', by: 'you', value: t });
}

function summary(r) {
  return {
    id: r.id, name: r.name, startedAt: r.startedAt, stoppedAt: r.stoppedAt, steps: r.steps.length, pages: Object.keys(r.pages).length,
    docs: r.docs || [], doc: r.doc == null ? -1 : r.doc,
  };
}

function status() {
  return current ? { ...summary(current), recent: current.steps.slice(-300) } : null;
}

function list() {
  if (!fs.existsSync(DIR)) return [];
  return fs.readdirSync(DIR).filter(f => f.endsWith('.json')).sort().reverse().map(f => {
    try { return summary(JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'))); } catch { return null; }
  }).filter(Boolean);
}

function load(id) {
  if (!/^[\p{L}\p{N}_-]+$/u.test(String(id || ''))) throw new Error('Bad recording id.');
  if (current && current.id === id) return current;
  const p = fileFor(id, 'json');
  if (!fs.existsSync(p)) throw new Error('No such recording.');
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

const cell = v => String(v == null || v === '' ? '—' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

function stepAction(s) {
  if (s.kind === 'page') return `page ${s.page}`;
  if (s.kind === 'press') return `press ${s.key}`;
  return s.kind;
}

function toMarkdown(r) {
  const docs = r.docs || [];
  const pageAt = {};
  let lastPage = '';
  for (const s of r.steps) { if (s.kind === 'page') lastPage = s.page; pageAt[s.n] = lastPage; }
  const out = [];
  out.push(`# Recording: ${r.name}`, '');
  out.push(`- KIPIS documents: ${docs.length ? docs.join(' → ') : '—'}`);
  out.push(`- Started: ${r.startedAt}`);
  out.push(`- Stopped: ${r.stoppedAt || '(still running)'}`);
  out.push(`- Steps: ${r.steps.length}; KIPIS pages mapped: ${Object.keys(r.pages).length}`, '');
  out.push('> Raw recording of the KIPIS part of the workflow, in the order it was done. Turn each');
  out.push('> document into a `steps.md` and a filler: name each value\'s source (Rule 4) and stop at');
  out.push('> `Saugoti` — steps marked HUMAN ONLY are never automated.', '');
  out.push('## Steps', '');
  out.push('| # | Document | By | Page | Action | Selector | Label / text | Value | Row / notes |');
  out.push('|---|---|---|---|---|---|---|---|---|');
  for (const s of r.steps) {
    const el = s.el || {};
    const doc = s.doc >= 0 ? `${s.doc + 1}. ${docs[s.doc]}` : '';
    const notes = [s.humanOnly ? '**HUMAN ONLY**' : '', el.matches ? `selector matches ${el.matches} elements` : '', s.kind === 'page' ? s.title : '', el.row || ''].filter(Boolean).join(' · ');
    out.push(`| ${s.n} | ${cell(doc)} | ${s.by} | ${cell(pageAt[s.n])} | ${cell(stepAction(s))} | ${cell(el.selector && '`' + el.selector + '`')} | ${cell(el.label || el.text)} | ${cell(s.value)} | ${cell(notes)} |`);
  }
  for (const [key, p] of Object.entries(r.pages)) {
    out.push('', `## KIPIS page ${key}: ${p.title}`, '', `URL: \`${p.url}\``, '');
    out.push('| # | Label | Tag/Type | Selector | ID | Value / options |');
    out.push('|---|---|---|---|---|---|');
    p.fields.forEach((f, i) => out.push(`| ${i + 1} | ${cell(f.label || f.text)} | ${f.tag}${f.type ? `[${f.type}]` : ''} | ${cell('`' + f.selector + '`')} | ${cell(f.id && '`' + f.id + '`')} | ${cell(f.value)} |`));
  }
  return out.join('\n') + '\n';
}

module.exports = { recorderScript, onBinding, start, addDoc, setDoc, stop, note, status, list, load, toMarkdown };
