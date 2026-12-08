// Developer window (/dev.html): record what the operator does in KIPIS, to build new automations.
const express  = require('express');
const recorder = require('../../KIPIS_skills/recorder');
const { sessionStatus } = require('../core/browser');

const router = express.Router();

const handle = fn => (req, res) => {
  try { res.json({ status: 'ok', ...(fn(req) || {}) }); }
  catch (err) { res.status(400).json({ status: 'error', message: err.message }); }
};

router.get('/rec', handle(() => ({ recording: recorder.status(), kipis: sessionStatus() })));
router.post('/rec/start', handle(req => ({ recording: recorder.start(req.body || {}) })));
router.post('/rec/doc', handle(req => { recorder.addDoc((req.body || {}).type); }));
router.post('/rec/doc/switch', handle(req => { recorder.setDoc((req.body || {}).index); }));
router.post('/rec/note', handle(req => { recorder.note((req.body || {}).text); }));
router.post('/rec/stop', handle(() => ({ recording: recorder.stop() })));
router.get('/recordings', handle(() => ({ recordings: recorder.list() })));

router.get('/recordings/:id', (req, res) => {
  try {
    const r = recorder.load(req.params.id);
    if (req.query.format === 'md') {
      res.type('text/markdown; charset=utf-8');
      if (req.query.download) res.attachment(`${r.id}.md`);
      return res.send(recorder.toMarkdown(r));
    }
    res.json({ status: 'ok', recording: r });
  } catch (err) { res.status(404).json({ status: 'error', message: err.message }); }
});

module.exports = router;
