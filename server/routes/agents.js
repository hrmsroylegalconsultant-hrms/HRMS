// Agents API (Configuration Agent, Payroll Processing Agent). Super Admin only, enforced here on every route (the floating icon is only a convenience).
// A Super Admin in Employee Mode is refused too: req.role is the effective role.
const router = require('express').Router();
const { limiters } = require('../ratelimit');
const { HttpError, auth, audit } = require('../lib');
const F = require('../agents/framework');
require('../agents/configAgent');
require('../agents/payrollAgent');

router.use(auth);
router.use(async (req, _res, next) => {
  if (req.role !== 'super_admin') {
    await audit(req, 'Agent Access Denied', { detail: `${req.method} ${req.path}`.slice(0, 100) }).catch(() => {});
    throw new HttpError(403, 'You do not have permission to do this');
  }
  next();
});
router.use((req, res, next) => (req.method === 'GET' ? next() : limiters.write(req, res, next)));

const ctxOf = (req) => ({ req, org: req.org, user: req.user, role: req.role, host: req.headers.host, cookie: req.headers.cookie });

router.get('/', async (req, res) => res.json({ agents: await F.listAgentsFor(req.org) }));
router.get('/history', async (req, res) => res.json({ items: await F.history(ctxOf(req), { agentId: F.agents.has(req.query.agentId) ? req.query.agentId : undefined, limit: parseInt(req.query.limit) || 30 }) }));
router.post('/:agentId/messages', async (req, res) => res.json(await F.handleMessage(ctxOf(req), { agentId: req.params.agentId, text: req.body?.text, replyTo: req.body?.replyTo, choose: typeof req.body?.choose === 'string' ? req.body.choose : undefined })));
router.post('/executions/:id/confirm', async (req, res) => res.json(await F.confirm(ctxOf(req), req.params.id)));
router.post('/executions/:id/cancel', async (req, res) => res.json(await F.cancel(ctxOf(req), req.params.id)));

module.exports = router;
