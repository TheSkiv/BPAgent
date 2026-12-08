// Container BL files (Smeltė → Ro-Ro on a flatrack) for the dashboard's Containers page. The work
// is in src/core/containerFiles.js; the KIPIS steps (they need the KIPIS lock) are in server.js.
const express = require('express');
const files   = require('../core/containerFiles');

const router = express.Router();
const handle = fn => async (req, res) => {
  try { res.json({ status: 'ok', ...(await fn(req) || {}) }); }
  catch (err) { res.status(400).json({ status: 'error', message: err.message }); }
};

router.get('/', handle(() => ({ files: files.list(), stages: files.STAGES })));
router.post('/scan', handle(async () => ({ count: await files.scan(), files: files.list() })));
router.post('/create', handle(req => ({ file: files.create(req.body?.bl) })));
router.get('/:id', handle(req => ({ file: files.get(req.params.id) })));
router.post('/:id', handle(req => ({ file: files.edit(req.params.id, req.body || {}) })));
router.post('/:id/title-page', handle(async req => ({ file: await files.makeTitlePage(req.params.id) })));
router.post('/:id/cmr/:no', handle(async req => ({ file: await files.makeCmr(req.params.id, req.params.no) })));
router.get('/:id/email/:kind', handle(req => {
  const k = req.params.kind;
  const email = k === 'customs' ? files.customsPreview(req.params.id) : k === 'roro' ? files.roroPreview(req.params.id) : files.dispatchPreview(req.params.id, req.query.container);
  return { email };
}));
// Sends mail: only on the operator's Send (SECURITY.md §5).
router.post('/:id/email/:kind/send', handle(async req => ({ file: await files.send(req.params.id, req.params.kind, req.body || {}) })));
router.post('/:id/upload', express.raw({ type: '*/*', limit: '25mb' }), handle(req => ({ file: files.upload(req.params.id, String(req.query.name || 'file.pdf'), req.body) })));

router.get('/:id/files/:name', (req, res) => {
  try {
    const p = files.filePath(req.params.id, req.params.name);
    const ext = p.toLowerCase().split('.').pop();
    res.type({ pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }[ext] || 'application/octet-stream');
    res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(req.params.name.replace(/^[a-z]+__/, ''))}`);
    res.sendFile(p);
  } catch (err) { res.status(404).json({ status: 'error', message: err.message }); }
});

module.exports = router;
