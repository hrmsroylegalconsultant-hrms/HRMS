// Recruitment Phase 4: Mark as Joined (/api/conversion). HR Admin and Super Admin; the salary hand-off inside it needs Super Admin (ctcAssign) and is skipped, never faked, otherwise.
const express = require('express');
const router = express.Router();
const O = require('../onboardingModels');
const C = require('../configModels');
const conversion = require('../conversion');
const { limiters } = require('../ratelimit');
const { HttpError, auth, can, isId } = require('../lib');
const { requireModule } = require('../entitlements');

router.use(auth, (req, res, next) => (req.method === 'GET' ? next() : limiters.write(req, res, next)));

const loadCase = async (req) => {
  const c = isId(req.params.caseId) && (await O.OnboardingCase.findById(req.params.caseId));
  if (!c) throw new HttpError(404, 'Onboarding case not found');
  return c;
};
const view = (v) => v && { status: v.status, attempts: v.attempts, employeeId: v.employeeId, employeeCode: v.employeeCode, actualJoiningDate: v.actualJoiningDate, earlyJoining: v.earlyJoining, steps: v.steps, failures: v.failures,
  offerComp: v.offerComp, ctc: v.ctc, requisition: v.requisition, byName: v.byName, completedAt: v.completedAt };

// What is still pending, without doing anything
router.get('/cases/:caseId', can('onboardingConvert'), async (req, res) => {
  const c = await loadCase(req);
  const q = { actualJoiningDate: req.query.actualJoiningDate, earlyJoining: req.query.earlyJoining === 'true' };
  const [e, conv] = await Promise.all([conversion.eligibility(req.org, c, q), C.OnboardingConversion.findOne({ caseId: c._id }).lean()]);
  res.json({ eligible: !e.pending.length, pending: e.pending, allowEarlyJoining: e.settings.allowEarlyJoining, scheduledJoiningDate: c.joiningDate, conversion: view(conv) });
});

router.post('/cases/:caseId/join', can('onboardingConvert'), async (req, res) => {
  const c = await loadCase(req);
  const r = await conversion.convert(req, c, req.body || {});
  if (r.blocked) return res.status(409).json({ error: 'Cannot mark as joined yet. Some items are still pending.', pending: r.blocked });
  res.status(201).json({ employee: { id: r.employee._id, employeeId: r.employee.employeeId }, conversion: view(r.conversion) });
});

// The salary hand-off on its own (Super Admin): when it was skipped or refused during the joining
router.post('/cases/:caseId/assign-ctc', requireModule('payroll'), can('ctcAssign'), async (req, res) => {
  const c = await loadCase(req);
  res.json(view(await conversion.assignCtc(req, c)));
});

module.exports = router;
