// Phase 8: Reports. Every report call is scoped on the server (Super Admin / HR Admin: the organization, Manager: direct reports, Employee: self),
// filtered and paged in the database, and audited by name only (which report and which filters were used, never the values or the data).
const router = require('express').Router();
const { ReportSchedule, ReportRun } = require('../models');
const { limiters } = require('../ratelimit');
const { HttpError, auth, can, isId } = require('../lib');
const { requireModule, assertEnabled } = require('../entitlements');
const R = require('../reports');
const X = require('../reportExport');
const S = require('../reportSchedule');
const storage = require('../storage');

router.use(auth);
router.use('/reports', (req, res, next) => (req.role === 'employee' ? next(new HttpError(403, 'Reports are not available to employees')) : next()));
router.use((req, res, next) => (req.method === 'GET' ? next() : limiters.write(req, res, next)));

const env = (req) => R.envFor(req);
const detail = (id, f, extra = '') => `Report: ${id}; Filters: ${R.appliedNames(f).join(', ') || 'none'}${extra}`;
const fmt = (req) => { const f = String(req.query.format || ''); if (!['xlsx', 'csv', 'pdf'].includes(f)) throw new HttpError(400, 'Choose Excel, CSV or PDF'); return f; };
const attach = (res, format, name) => { res.set({ 'Content-Type': X.MIME[format], 'Content-Disposition': `attachment; filename="${name.replace(/[^\w.-]/g, '_')}"` }); };

router.get('/reports', async (req, res) => {
  const e = await env(req);
  res.json({ role: e.role, reports: R.catalogFor(e), legend: R.CODE_LEGEND, periods: S.PERIODS });
});
router.get('/reports/filters', async (req, res) => res.json(await R.filterOptions(await env(req))));
router.get('/reports/employees', async (req, res) => res.json(await R.searchEmployees(await env(req), req.query.q)));
router.get('/reports/day-detail', requireModule('attendance'), async (req, res) => res.json(await R.dayDetail(await env(req), req.query.employeeId, req.query.date)));

// ---------- Muster Roll ----------
router.use('/reports/muster-roll', requireModule('attendance'));
router.get('/reports/muster-roll', async (req, res) => {
  const e = await env(req), data = await R.runMuster(e, req.query);
  if (data.page === 1 && req.query.totals !== '0') await R.logAudit(e, 'Muster Roll Generated', `Month: ${data.month}; Filters: ${data.applied.join(', ') || 'none'}; Rows: ${data.total}`);
  res.json(data);
});
router.get('/reports/muster-roll/export', limiters.reportExport, async (req, res) => {
  const e = await env(req), format = fmt(req), f = R.parseFilters(req.query, e, R.MUSTER);
  const lock = await R.musterLock(e, f.month);
  attach(res, format, X.fileName('muster-roll', f, format));
  const rows = await X.exportMuster(e, f, format, res, lock);
  await R.logAudit(e, 'Muster Roll Exported', `Month: ${f.month}; Format: ${format}; Filters: ${R.appliedNames(f).join(', ') || 'none'}; Rows: ${rows}`);
});
router.post('/reports/muster-roll/lock', can('musterLock'), async (req, res) => {
  const e = await env(req), out = await R.lockMuster(e, req.body.month, req.body.reason);
  await R.logAudit(e, 'Muster Roll Locked', `Month: ${req.body.month}`);
  res.status(201).json(out);
});
router.post('/reports/muster-roll/unlock', can('musterLock'), async (req, res) => {
  const e = await env(req), out = await R.unlockMuster(e, req.body.month, req.body.reason);
  await R.logAudit(e, 'Muster Roll Unlocked', `Month: ${req.body.month}`);
  res.json(out);
});

// ---------- scheduled reports (HR/Admin) ----------
const mine = async (req) => {
  const s = isId(req.params.id) && (await ReportSchedule.findOne({ _id: req.params.id, organizationId: req.org }));
  if (!s) throw new HttpError(404, 'Schedule not found');
  return s;
};
router.get('/reports/schedules', can('reportSchedule'), async (req, res) => {
  const items = await ReportSchedule.find({ organizationId: req.org }).sort({ name: 1 }).lean();
  res.json({ items: items.map(S.scheduleView), periods: S.PERIODS });
});
router.post('/reports/schedules', can('reportSchedule'), async (req, res) => {
  const e = await env(req), d = await S.parseSchedule(e, req.body);
  let s;
  try { s = await ReportSchedule.create({ ...d, organizationId: req.org, createdBy: req.user._id, createdByName: req.user.name, nextRunAt: d.active ? S.nextRun(d, new Date(), e.ctx.tz) : undefined }); } catch (x) { if (x.code === 11000) throw new HttpError(409, 'A schedule with this name already exists'); throw x; }
  await R.logAudit(e, 'Scheduled Report Created', `Report: ${d.reportId}; Frequency: ${d.frequency}; Format: ${d.format}`);
  res.status(201).json(S.scheduleView(s));
});
// A schedule runs with the access of whoever last saved it
router.put('/reports/schedules/:id', can('reportSchedule'), async (req, res) => {
  const s = await mine(req), e = await env(req), d = await S.parseSchedule(e, req.body);
  Object.assign(s, d, { createdBy: req.user._id, createdByName: req.user.name, nextRunAt: d.active ? S.nextRun(d, new Date(), e.ctx.tz) : undefined });
  s.set('dayOfWeek', d.frequency === 'weekly' ? d.dayOfWeek : undefined); s.set('dayOfMonth', d.frequency === 'monthly' ? d.dayOfMonth : undefined); s.markModified('filters');
  try { await s.save(); } catch (x) { if (x.code === 11000) throw new HttpError(409, 'A schedule with this name already exists'); throw x; }
  await R.logAudit(e, 'Scheduled Report Updated', `Report: ${d.reportId}; Frequency: ${d.frequency}; Format: ${d.format}`);
  res.json(S.scheduleView(s));
});
router.delete('/reports/schedules/:id', can('reportSchedule'), async (req, res) => {
  const s = await mine(req), e = await env(req);
  const runs = await ReportRun.find({ schedule: s._id }).select('file').lean();
  await Promise.all(runs.map((r) => storage.del(r.file?.key).catch(() => {})));
  await ReportRun.deleteMany({ schedule: s._id });
  await s.deleteOne();
  await R.logAudit(e, 'Scheduled Report Deleted', `Report: ${s.reportId}`);
  res.json({ ok: true });
});
router.post('/reports/schedules/:id/run', can('reportSchedule'), limiters.reportExport, async (req, res) => {
  const s = await mine(req);
  const mod = R.moduleOfReport(s.reportId);
  if (mod) await assertEnabled(req.org, mod, { req, source: 'api', detail: `POST /reports/schedules/${s._id}/run` });
  res.json(S.runView(await S.runSchedule(s)));
});
router.get('/reports/schedules/:id/runs', can('reportSchedule'), async (req, res) => {
  const s = await mine(req);
  res.json({ items: (await ReportRun.find({ schedule: s._id }).sort({ at: -1 }).limit(30).lean()).map(S.runView) });
});
router.get('/reports/schedules/:id/runs/:runId/file', can('reportSchedule'), limiters.reportExport, async (req, res) => {
  const s = await mine(req);
  const mod = R.moduleOfReport(s.reportId);
  if (mod) await assertEnabled(req.org, mod, { req, source: 'api', detail: `GET /reports/schedules/${s._id}/runs/${req.params.runId}/file` });
  const run = isId(req.params.runId) && (await ReportRun.findOne({ _id: req.params.runId, schedule: s._id }));
  if (!run?.file?.key) throw new HttpError(404, 'File not found');
  await R.logAudit(await env(req), 'Report Exported', `Report: ${run.reportId}; Format: ${run.format}; Scheduled file downloaded`);
  res.set({ 'Content-Type': run.file.mime, 'Content-Disposition': `attachment; filename="${run.file.name.replace(/[^\w.-]/g, '_')}"` });
  res.send(await storage.get(run.file.key));
});

// ---------- standard reports ----------
router.get('/reports/data/:id', async (req, res) => {
  const e = await env(req), d = R.defOf(req.params.id, e), data = await R.run(e, d, req.query);
  if (data.page === 1 && req.query.totals !== '0') await R.logAudit(e, 'Report Generated', detail(d.id, data.filters, `; Rows: ${data.total}`));
  res.json(data);
});
router.get('/reports/export/:id', limiters.reportExport, async (req, res) => {
  const e = await env(req), d = R.defOf(req.params.id, e), format = fmt(req), f = R.parseFilters(req.query, e, d);
  attach(res, format, X.fileName(d.id, f, format));
  const rows = await X.exportReport(e, d, f, req.query, format, res);
  await R.logAudit(e, 'Report Exported', detail(d.id, f, `; Format: ${format}; Rows: ${rows}`));
});

module.exports = router;
