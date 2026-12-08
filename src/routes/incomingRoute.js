// Incoming trucks (ANT VARTU → Yara's documents → reply → KIPIS numbers → Title Page) for the
// dashboard. The work itself is in src/core/incomingTrucks.js.
const express  = require('express');
const incoming = require('../core/incomingTrucks');

const router = express.Router();

const handle = fn => async (req, res) => {
  try { res.json({ status: 'ok', ...(await fn(req) || {}) }); }
  catch (err) { res.status(400).json({ status: 'error', message: err.message }); }
};

router.get('/', handle(() => ({ trucks: incoming.list() })));
router.post('/scan', handle(async () => ({ count: await incoming.scan(), trucks: incoming.list() })));
router.get('/:id', handle(req => ({ truck: incoming.get(req.params.id) })));
router.post('/:id', handle(req => ({ truck: incoming.edit(req.params.id, req.body || {}) })));
router.get('/:id/reply', handle(req => ({ reply: incoming.replyPreview(req.params.id) })));
// Sends mail: only on the operator's Send (SECURITY.md §5).
router.post('/:id/reply/send', handle(async req => ({ truck: await incoming.sendReply(req.params.id, req.body || {}) })));
router.get('/:id/dispatch', handle(req => ({ dispatch: incoming.dispatchPreview(req.params.id, req.query.terminal || 'roro') })));
// Sends mail: only on the operator's Send (SECURITY.md §5).
router.post('/:id/dispatch/send', handle(async req => ({ truck: await incoming.sendDispatch(req.params.id, req.body || {}) })));
router.post('/:id/reread-goods', handle(async req => ({ truck: await incoming.rereadGoods(req.params.id) })));
router.post('/:id/title-page', handle(async req => ({ truck: await incoming.makeTitlePage(req.params.id) })));

router.get('/:id/files/:name', (req, res) => {
  try {
    const p = incoming.filePath(req.params.id, req.params.name);
    res.type(p.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(req.params.name.replace(/^[a-z]+__/, ''))}`);
    res.sendFile(p);
  } catch (err) { res.status(404).json({ status: 'error', message: err.message }); }
});

module.exports = router;
