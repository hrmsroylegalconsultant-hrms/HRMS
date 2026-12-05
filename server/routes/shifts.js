// Phase 5: shift setup, assignment (individual / bulk / change / remove) with history, rotations, weekly off and the shift calendar.
// Assignments are effective-dated and never deleted; attendance already recorded keeps the shift it was worked under (snapshot on the row).
const router = require('express').Router();
const { Employee, Master, Organization, Shift, ShiftRotation, ShiftAssignment, ShiftChange, Attendance, SHIFT_TYPES, FORMER } = require('../models');
const { limiters } = require('../ratelimit');
const { HttpError, bad, auth, can, allow, audit, isId, esc, paging } = require('../lib');
const { requireModule } = require('../entitlements');
const { currentRules } = require('./config');
const A = require('../attendance');
const SH = require('../shifts');

router.use(['/shifts', '/shift-assignments', '/weekly-off', '/shift-history', '/shift-rotations', '/shift-calendar'], auth, requireModule('attendance'), (req, res, next) => (req.method === 'GET' ? next() : limiters.write(req, res, next)));

const HR = ['super_admin', 'hr_admin'];
const staff = allow('super_admin', 'hr_admin', 'manager');
const CODE = /^[A-Z0-9_-]{1,12}$/;
const ACTIONS = ['none', 'half_day', 'loss_of_pay', 'deduct_leave'];
const str = (v) => String(v ?? '').trim();
const num = (v, min, max, int) => { const n = typeof v === 'number' ? v : v === '' || v == null ? NaN : Number(v); return Number.isFinite(n) && n >= min && n <= max && (!int || Number.isInteger(n)) ? n : null; };
const dayList = (v) => Array.isArray(v) && v.length <= 6 && v.every((n) => Number.isInteger(n) && n >= 0 && n <= 6) && new Set(v).size === v.length;
const nameOf = (e) => `${e.firstName} ${e.lastName}`;
const today = async (req) => (await A.loadCtx(req.org)).today;
const maxDate = '9999-12-31';

// ======================================================================
// Shifts
// ======================================================================
const shiftView = (s, n = 0) => ({
  id: s._id, name: s.name, code: s.code, type: s.type, startTime: s.startTime, endTime: s.endTime, overnight: s.type === 'overnight', breakMinutes: s.breakMinutes, workingHours: s.workingHours,
  minimumWorkingHours: s.minimumWorkingHours, halfDayHours: s.halfDayHours, graceMinutes: s.graceMinutes, lateComing: s.lateComing, earlyLeaving: s.earlyLeaving, lateLopAfter: s.lateLopAfter ?? null,
  weeklyOff: s.weeklyOff ?? null, active: s.active, assignedCount: n,
});

router.get('/shifts', staff, async (req, res) => {
  const filter = { organizationId: req.org };
  if (req.query.status === 'active' || req.query.status === 'inactive') filter.active = req.query.status === 'active';
  const q = str(req.query.q).slice(0, 100);
  if (q) { const r = { $regex: esc(q), $options: 'i' }; filter.$or = [{ name: r }, { code: r }]; }
  const t = new Date(await today(req));
  const [items, counts] = await Promise.all([
    Shift.find(filter).sort({ name: 1 }).lean(),
    ShiftAssignment.aggregate([{ $match: { organizationId: req.org, status: 'active', shift: { $ne: null }, effectiveFrom: { $lte: t }, $or: [{ effectiveTo: null }, { effectiveTo: { $gte: t } }] } }, { $group: { _id: '$shift', n: { $sum: 1 } } }]),
  ]);
  const n = new Map(counts.map((c) => [String(c._id), c.n]));
  res.json(items.map((s) => shiftView(s, n.get(String(s._id)) || 0)));
});

const parseShift = async (req, existing) => {
  const b = req.body, errors = {}, d = {};
  const rules = await currentRules(await Organization.findById(req.org));
  d.name = str(b.name); if (!d.name || d.name.length > 80) errors.name = 'Required (max 80 characters)';
  d.code = str(b.code).toUpperCase(); if (!CODE.test(d.code)) errors.code = 'Required: 1-12 letters, digits, - or _';
  d.type = b.type; if (!SHIFT_TYPES.includes(d.type)) errors.type = 'Choose fixed, overnight or flexible';
  const flexible = d.type === 'flexible';
  if (!errors.type && !flexible) {
    for (const k of ['startTime', 'endTime']) { if (A.isHm(b[k])) d[k] = b[k]; else errors[k] = 'Use HH:MM (24-hour)'; }
    if (!errors.startTime && !errors.endTime) {
      const a = SH.hm2min(d.startTime), z = SH.hm2min(d.endTime);
      if (a === z) errors.endTime = 'End time must differ from start time';
      else if (d.type === 'fixed' && z < a) errors.endTime = 'A fixed shift ends the same day. Choose "Overnight" for a shift that crosses midnight';
      else if (d.type === 'overnight' && z > a) errors.endTime = 'An overnight shift ends the next day, so its end time is earlier than its start time';
    }
  }
  const brk = num(b.breakMinutes ?? 0, 0, 480, true); if (brk === null) errors.breakMinutes = 'Enter minutes between 0 and 480'; else d.breakMinutes = brk;
  const span = !flexible && !errors.startTime && !errors.endTime && d.startTime ? SH.spanMinutes(d.startTime, d.endTime) : null;
  if (span && brk !== null && brk >= span) errors.breakMinutes = 'Break must be shorter than the shift';
  // hours for a full day: given, or the shift length less the break
  const wh = b.workingHours === undefined || b.workingHours === '' ? (span && brk !== null && brk < span ? (span - brk) / 60 : null) : num(b.workingHours, 0.5, 24);
  if (wh === null) errors.workingHours = flexible ? 'Enter the hours required per day (0.5-24)' : 'Enter hours between 0.5 and 24'; else d.workingHours = Math.round(wh * 100) / 100;
  if (span && d.workingHours > span / 60) errors.workingHours = 'Cannot be longer than the shift';
  for (const [k, dflt] of [['minimumWorkingHours', rules.minimumWorkingHours], ['halfDayHours', rules.halfDayHours]]) {
    const n = num(b[k] === undefined || b[k] === '' ? Math.min(dflt, d.workingHours ?? dflt) : b[k], 0, 24);
    if (n === null) errors[k] = 'Enter hours between 0 and 24'; else if (d.workingHours && n > d.workingHours) errors[k] = 'Cannot exceed the working hours'; else d[k] = n;
  }
  if (flexible) d.graceMinutes = 0;
  else { const g = num(b.graceMinutes ?? rules.gracePeriodMinutes, 0, 180, true); if (g === null) errors.graceMinutes = 'Enter minutes between 0 and 180'; else d.graceMinutes = g; }
  for (const k of ['lateComing', 'earlyLeaving']) {
    if (flexible) { d[k] = undefined; continue; } // no fixed times to be late or early for
    const v = b[k] ?? rules[k], n = num(v?.allowedPerMonth, 0, 31, true);
    if (n === null || !ACTIONS.includes(v?.action)) errors[k] = 'Enter allowed occurrences per month (0-31) and an action'; else d[k] = { allowedPerMonth: n, action: v.action };
  }
  if (b.lateLopAfter == null || b.lateLopAfter === '' || flexible) d.lateLopAfter = undefined;
  else { const n = num(b.lateLopAfter, 1, 31, true); if (n === null) errors.lateLopAfter = 'Enter late days between 1 and 31'; else d.lateLopAfter = n; }
  if (b.weeklyOff == null) d.weeklyOff = undefined; else if (dayList(b.weeklyOff)) d.weeklyOff = [...b.weeklyOff].sort(); else errors.weeklyOff = 'Choose up to six days of the week';
  if (typeof b.active === 'boolean') d.active = b.active; else if (!existing) d.active = true;
  if (flexible) { d.startTime = undefined; d.endTime = undefined; }
  if (Object.keys(errors).length) throw bad(errors);
  return d;
};
const dup = (e) => (e.code === 11000 ? bad({ [Object.keys(e.keyPattern || {}).includes('name') ? 'name' : 'code']: 'Already exists' }) : e);
const FIELDS = ['name', 'code', 'type', 'startTime', 'endTime', 'breakMinutes', 'workingHours', 'minimumWorkingHours', 'halfDayHours', 'graceMinutes', 'lateComing', 'earlyLeaving', 'lateLopAfter', 'weeklyOff', 'active'];
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

router.post('/shifts', can('shiftManagement'), async (req, res) => {
  const d = await parseShift(req);
  let s;
  try { s = await Shift.create({ organizationId: req.org, ...d }); } catch (e) { throw dup(e); }
  await audit(req, 'Shift Created', { detail: `Code: ${s.code}` });
  res.status(201).json(shiftView(s));
});

router.put('/shifts/:id', can('shiftManagement'), async (req, res) => {
  const s = isId(req.params.id) && (await Shift.findOne({ _id: req.params.id, organizationId: req.org }));
  if (!s) throw new HttpError(404, 'Shift not found');
  const d = await parseShift(req, s);
  const before = s.toObject();
  const changed = FIELDS.filter((k) => !same(before[k], d[k]));
  Object.assign(s, d);
  try { await s.save(); } catch (e) { throw dup(e); }
  const other = changed.filter((k) => k !== 'weeklyOff');
  if (other.length) await audit(req, 'Shift Updated', { detail: `Code: ${s.code}; Fields: ${other.join(', ')}` });
  if (changed.includes('weeklyOff')) await audit(req, 'Weekly Off Changed', { detail: `Shift: ${s.code}` });
  res.json(shiftView(s));
});

// ======================================================================
// Assignment
// ======================================================================
const masterNames = async (org) => new Map((await Master.find({ organizationId: org }).select('name').lean()).map((m) => [String(m._id), m.name]));
const rotName = async (id) => (await ShiftRotation.findById(id).select('name').lean())?.name;
// "General (09:30–18:30)", "Rotation: Weekly", or the organization default when nothing is assigned
const labelOn = async (r) => (r.via === 'rotation' ? `Rotation: ${await rotName(r.assignment.rotation)}` : r.assigned ? SH.labelOf(r.shift) : `${SH.labelOf(r.shift)} · default`);

// Makes `target` ({shift} or {rotation}) apply to emp over [from, to]. Whatever it overlaps is cut short or marked superseded, never deleted;
// if the new assignment is temporary, the overlapped one resumes after it.
const place = async (org, emp, target, from, to, by) => {
  const hit = await ShiftAssignment.find({ organizationId: org, employee: emp._id, status: 'active', effectiveFrom: { $lte: new Date(to || maxDate) }, $or: [{ effectiveTo: null }, { effectiveTo: { $gte: new Date(from) } }] });
  for (const x of hit) {
    const xTo = x.effectiveTo && SH.ymdOf(x.effectiveTo);
    if (to && (!xTo || xTo > to)) await ShiftAssignment.create({ organizationId: org, employee: emp._id, shift: x.shift, rotation: x.rotation, effectiveFrom: new Date(SH.addDays(to, 1)), effectiveTo: x.effectiveTo, createdBy: x.createdBy, createdByName: x.createdByName });
    if (SH.ymdOf(x.effectiveFrom) < from) x.effectiveTo = new Date(SH.addDays(from, -1)); else x.status = 'superseded';
    await x.save();
  }
  if (target) await ShiftAssignment.create({ organizationId: org, employee: emp._id, ...target, effectiveFrom: new Date(from), effectiveTo: to ? new Date(to) : undefined, createdBy: by._id, createdByName: by.name });
};

// Validates an assign request and works out, per employee, what would change. Used by both the confirmation preview and the real thing.
const plan = async (req, ctx) => {
  const b = req.body, errors = {};
  const ids = Array.isArray(b.employeeIds) ? [...new Set(b.employeeIds)] : [];
  if (!ids.length || ids.length > 2000 || !ids.every(isId)) errors.employeeIds = 'Select at least one employee';
  const from = b.effectiveFrom, to = b.effectiveTo || undefined;
  if (!A.isYmd(from)) errors.effectiveFrom = 'Enter a valid date';
  if (to && (!A.isYmd(to) || to < from)) errors.effectiveTo = 'Must be on or after the effective-from date';
  let target, targetLabel, targetCode;
  if (isId(b.shiftId)) {
    const s = await Shift.findOne({ _id: b.shiftId, organizationId: req.org });
    if (!s || !s.active) errors.shiftId = 'Choose an active shift'; else { target = { shift: s._id }; targetLabel = SH.labelOf(SH.snapshotOf(s)); targetCode = `Shift: ${s.code}`; }
  } else if (isId(b.rotationId)) {
    const r = await ShiftRotation.findOne({ _id: b.rotationId, organizationId: req.org });
    if (!r || !r.active) errors.rotationId = 'Choose an active rotation'; else { target = { rotation: r._id }; targetLabel = `Rotation: ${r.name}`; targetCode = `Rotation: ${r.name}`; }
  } else errors.shiftId = 'Choose a shift or a rotation';
  if (Object.keys(errors).length) throw bad(errors);
  const all = await Employee.find({ organizationId: req.org, _id: { $in: ids } });
  if (all.length !== ids.length) throw bad({ employeeIds: 'Some selected employees were not found' });
  if (req.role !== 'super_admin' && ids.includes(String(req.user.employeeId))) throw new HttpError(403, 'You cannot change your own shift. Ask another admin');
  const rows = [], skipped = [];
  for (const e of all) {
    if (FORMER.includes(e.employmentStatus)) { skipped.push({ code: e.employeeId, reason: 'Not an active employee' }); continue; }
    const cur = (await SH.resolveOne(ctx, e, from));
    const unchanged = cur.assigned && String(cur.assignment.shift || '') === String(target.shift || '') && String(cur.assignment.rotation || '') === String(target.rotation || '') && !to && !cur.assignment.effectiveTo;
    rows.push({ emp: e, previous: await labelOn(cur), kind: cur.assigned ? 'changed' : 'assigned', unchanged });
  }
  return { rows, skipped, target, targetLabel, targetCode, from, to, remark: str(b.remark).slice(0, 200) || undefined };
};

router.post('/shift-assignments/preview', can('shiftManagement'), async (req, res) => {
  const ctx = await A.loadCtx(req.org), p = await plan(req, ctx), names = await masterNames(req.org);
  res.json({
    shift: p.targetLabel, effectiveFrom: p.from, effectiveTo: p.to || null, skipped: p.skipped,
    willChange: p.rows.filter((r) => !r.unchanged).length, unchanged: p.rows.filter((r) => r.unchanged).length,
    rows: p.rows.map((r) => ({ id: r.emp._id, code: r.emp.employeeId, name: nameOf(r.emp), department: names.get(String(r.emp.departmentId)), previous: r.previous, next: p.targetLabel, unchanged: r.unchanged })),
  });
});

router.post('/shift-assignments/assign', can('shiftManagement'), async (req, res) => {
  const ctx = await A.loadCtx(req.org), p = await plan(req, ctx), now = new Date();
  const todo = p.rows.filter((r) => !r.unchanged), bulk = todo.length > 1;
  for (const r of todo) {
    await place(req.org, r.emp, p.target, p.from, p.to, req.user);
    await ShiftChange.create({ organizationId: req.org, employee: r.emp._id, kind: r.kind, previousLabel: r.previous, newLabel: p.targetLabel, effectiveFrom: new Date(p.from), effectiveTo: p.to ? new Date(p.to) : undefined, bulk, remark: p.remark, changedBy: req.user._id, changedByName: req.user.name, changedAt: now });
    if (!bulk) await audit(req, r.kind === 'assigned' ? 'Shift Assigned' : 'Shift Changed', { employee: r.emp, detail: `${p.targetCode}; From: ${p.from}` });
  }
  if (bulk) await audit(req, 'Bulk Shift Assignment', { detail: `${p.targetCode}; Employees: ${todo.length}; From: ${p.from}` });
  res.json({ applied: todo.length, unchanged: p.rows.length - todo.length, skipped: p.skipped });
});

// Remove: from the given date the employee follows the organization's default shift again.
router.post('/shift-assignments/remove', can('shiftManagement'), async (req, res) => {
  const ctx = await A.loadCtx(req.org), b = req.body;
  const ids = Array.isArray(b.employeeIds) ? [...new Set(b.employeeIds)] : [];
  if (!ids.length || ids.length > 2000 || !ids.every(isId)) throw bad({ employeeIds: 'Select at least one employee' });
  const from = b.effectiveFrom || ctx.today;
  if (!A.isYmd(from)) throw bad({ effectiveFrom: 'Enter a valid date' });
  if (req.role !== 'super_admin' && ids.includes(String(req.user.employeeId))) throw new HttpError(403, 'You cannot change your own shift. Ask another admin');
  const emps = await Employee.find({ organizationId: req.org, _id: { $in: ids } });
  if (emps.length !== ids.length) throw bad({ employeeIds: 'Some selected employees were not found' });
  const remark = str(b.remark).slice(0, 200) || undefined;
  let removed = 0;
  for (const e of emps) {
    const cur = await SH.resolveOne(ctx, e, from);
    if (!cur.assigned) continue;
    await place(req.org, e, null, from);
    await ShiftChange.create({ organizationId: req.org, employee: e._id, kind: 'removed', previousLabel: await labelOn(cur), newLabel: `${SH.labelOf(SH.defaultShift(ctx.rules))} · default`, effectiveFrom: new Date(from), bulk: ids.length > 1, remark, changedBy: req.user._id, changedByName: req.user.name });
    if (ids.length === 1) await audit(req, 'Shift Removed', { employee: e, detail: `From: ${from}` });
    removed++;
  }
  if (ids.length > 1 && removed) await audit(req, 'Shift Removed', { detail: `Employees: ${removed}; From: ${from}` });
  res.json({ removed, skipped: emps.length - removed });
});

// Employees with the shift they work today (HR/Admin). Filters resolve in the database; a shift/status filter resolves all matches first.
router.get('/shift-assignments', can('shiftManagement'), async (req, res) => {
  const ctx = await A.loadCtx(req.org), q = req.query;
  const filter = { organizationId: req.org, employmentStatus: { $nin: FORMER } };
  for (const k of ['departmentId', 'designationId', 'locationId', 'businessUnitId', 'employeeTypeId']) if (q[k]) { if (!isId(q[k])) throw bad({ [k]: 'Invalid' }); filter[k] = q[k]; }
  const term = str(q.q).toLowerCase().slice(0, 100);
  if (term) filter.searchText = { $regex: esc(term) };
  const post = q.shiftId || q.status || q.idsOnly;
  const { limit, page, skip } = paging(q);
  let emps = await (post ? Employee.find(filter).sort({ employeeId: 1 }).limit(2000) : Employee.find(filter).sort({ employeeId: 1 }).skip(skip).limit(limit));
  const total = post ? 0 : await Employee.countDocuments(filter);
  const R = await SH.loadResolver(ctx, emps, ctx.today);
  let rows = emps.map((e) => ({ e, r: R.on(e, ctx.today) }));
  if (q.shiftId) rows = rows.filter(({ r }) => String(r.shift.shiftId || '') === q.shiftId);
  if (q.status === 'assigned' || q.status === 'unassigned') rows = rows.filter(({ r }) => r.assigned === (q.status === 'assigned'));
  if (q.idsOnly) return res.json({ ids: rows.map(({ e }) => e._id), total: rows.length });
  const count = post ? rows.length : total;
  if (post) rows = rows.slice(skip, skip + limit);
  emps = rows.map(({ e }) => e);
  const [names, upcoming, rots] = await Promise.all([
    masterNames(req.org),
    ShiftAssignment.find({ organizationId: req.org, status: 'active', employee: { $in: emps.map((e) => e._id) }, effectiveFrom: { $gt: new Date(ctx.today) } }).sort({ effectiveFrom: 1 }).lean(),
    ShiftRotation.find({ organizationId: req.org }).select('name').lean(),
  ]);
  const rn = new Map(rots.map((r) => [String(r._id), r.name]));
  const shifts = new Map((await Shift.find({ organizationId: req.org, _id: { $in: upcoming.map((u) => u.shift).filter(Boolean) } }).select('name code').lean()).map((s) => [String(s._id), s]));
  const next = new Map(); for (const u of upcoming) if (!next.has(String(u.employee))) next.set(String(u.employee), u);
  const orgOff = [0, 1, 2, 3, 4, 5, 6].filter((d) => ctx.rules.weeklyOff.includes(d) || !ctx.rules.workingDays.includes(d));
  res.json({
    items: rows.map(({ e, r }) => {
      const up = next.get(String(e._id));
      return {
        id: e._id, code: e.employeeId, name: nameOf(e), department: names.get(String(e.departmentId)), designation: names.get(String(e.designationId)), location: names.get(String(e.locationId)),
        shift: { id: r.shift.shiftId, name: r.via === 'rotation' ? `Rotation: ${rn.get(String(r.assignment.rotation))}` : r.shift.name, today: r.shift.name, code: r.shift.code, start: r.shift.start, end: r.shift.end, flexible: !!r.shift.flexible, via: r.via, rotationId: r.assignment?.rotation },
        effectiveFrom: r.assignment?.effectiveFrom, effectiveTo: r.assignment?.effectiveTo, status: r.assigned ? 'assigned' : 'unassigned',
        weeklyOff: r.weeklyOff ?? orgOff, weeklyOffCustom: r.weeklyOff !== undefined,
        upcoming: up && { shift: up.rotation ? `Rotation: ${rn.get(String(up.rotation))}` : shifts.get(String(up.shift))?.name, from: up.effectiveFrom },
      };
    }),
    total: count, page, pages: Math.max(Math.ceil(count / limit), 1),
  });
});

// Weekly off for employees: pass days [0-6] (Sunday = 0) or null to follow the shift / organization again.
router.put('/weekly-off', can('shiftManagement'), async (req, res) => {
  const b = req.body, ids = Array.isArray(b.employeeIds) ? [...new Set(b.employeeIds)] : [];
  if (!ids.length || ids.length > 2000 || !ids.every(isId)) throw bad({ employeeIds: 'Select at least one employee' });
  if (b.weeklyOff !== null && !dayList(b.weeklyOff)) throw bad({ weeklyOff: 'Choose up to six days of the week' });
  if (req.role !== 'super_admin' && ids.includes(String(req.user.employeeId))) throw new HttpError(403, 'You cannot change your own weekly off. Ask another admin');
  const emps = await Employee.find({ organizationId: req.org, _id: { $in: ids } });
  if (emps.length !== ids.length) throw bad({ employeeIds: 'Some selected employees were not found' });
  const next = b.weeklyOff === null ? undefined : [...b.weeklyOff].sort();
  let changed = 0;
  for (const e of emps) {
    if (same(e.weeklyOffOverride?.toObject?.() ?? e.weeklyOffOverride, next)) continue;
    e.weeklyOffOverride = next; await e.save(); changed++;
    await audit(req, 'Weekly Off Changed', { employee: e, detail: next ? `Days: ${next.join(',') || 'none'}` : 'Back to shift default' });
  }
  res.json({ changed });
});

// ======================================================================
// History
// ======================================================================
// Which employee's records the caller may see: HR any; a manager their reports; everyone themselves.
const viewable = async (req, id) => {
  if (!id || String(id) === String(req.user.employeeId)) {
    const e = req.user.employeeId && (await Employee.findOne({ _id: req.user.employeeId, organizationId: req.org }));
    if (!e) throw new HttpError(403, 'No employee profile is linked to your account');
    return e;
  }
  const e = req.role !== 'employee' && isId(id) && (await Employee.findOne({ _id: id, organizationId: req.org }));
  if (!e || !(HR.includes(req.role) || (req.role === 'manager' && String(e.reportingManagerId) === String(req.user.employeeId)))) throw new HttpError(404, 'Employee not found');
  return e;
};

router.get('/shift-history', async (req, res) => {
  const { limit, page, skip } = paging(req.query);
  const filter = { organizationId: req.org };
  const all = !req.query.employeeId && HR.includes(req.role); // HR without an employee: recent changes across the organization
  if (!all) filter.employee = (await viewable(req, req.query.employeeId))._id;
  const [items, total] = await Promise.all([ShiftChange.find(filter).sort({ changedAt: -1 }).skip(skip).limit(limit).lean(), ShiftChange.countDocuments(filter)]);
  const emps = new Map((await Employee.find({ _id: { $in: items.map((i) => i.employee) } }).select('employeeId firstName lastName').lean()).map((e) => [String(e._id), e]));
  res.json({
    items: items.map((c) => { const e = emps.get(String(c.employee)); return { id: c._id, employee: all && e ? { code: e.employeeId, name: nameOf(e) } : undefined, kind: c.kind, previous: c.previousLabel, next: c.newLabel, effectiveFrom: c.effectiveFrom, effectiveTo: c.effectiveTo, changedBy: c.changedByName, changedAt: c.changedAt, bulk: !!c.bulk, remark: c.remark }; }),
    total, page, pages: Math.max(Math.ceil(total / limit), 1),
  });
});

// ======================================================================
// Rotations
// ======================================================================
const rotView = (r, shifts, emps) => ({
  id: r._id, name: r.name, unit: r.unit, periodLength: r.periodLength, startDate: SH.ymdOf(r.startDate), active: r.active,
  steps: r.steps.map((s, i) => ({ order: i + 1, shiftId: s.shift, shift: shifts.get(String(s.shift))?.name, code: shifts.get(String(s.shift))?.code })),
  employees: emps.map((e) => ({ id: e._id, code: e.employeeId, name: nameOf(e) })),
});
// Employees whose assignment on `ymd` is this rotation
const onRotation = async (org, rotId, ymd) => {
  const t = new Date(ymd);
  const a = await ShiftAssignment.find({ organizationId: org, rotation: rotId, status: 'active', effectiveFrom: { $lte: t }, $or: [{ effectiveTo: null }, { effectiveTo: { $gte: t } }] }).select('employee').lean();
  return Employee.find({ organizationId: org, _id: { $in: a.map((x) => x.employee) } }).sort({ employeeId: 1 }).select('employeeId firstName lastName').lean();
};

router.get('/shift-rotations', staff, async (req, res) => {
  const [rots, shifts, t] = await Promise.all([ShiftRotation.find({ organizationId: req.org }).sort({ name: 1 }).lean(), Shift.find({ organizationId: req.org }).select('name code').lean(), today(req)]);
  const sm = new Map(shifts.map((s) => [String(s._id), s]));
  res.json(await Promise.all(rots.map(async (r) => rotView(r, sm, await onRotation(req.org, r._id, t)))));
});

const saveRotation = async (req, existing) => {
  const ctx = await A.loadCtx(req.org), b = req.body, errors = {}, d = {};
  d.name = str(b.name); if (!d.name || d.name.length > 80) errors.name = 'Required (max 80 characters)';
  d.unit = b.unit === 'days' ? 'days' : 'weeks';
  const len = num(b.periodLength, 1, d.unit === 'weeks' ? 26 : 180, true); if (len === null) errors.periodLength = `Enter a whole number of ${d.unit}`; else d.periodLength = len;
  if (A.isYmd(b.startDate)) d.startDate = new Date(b.startDate); else errors.startDate = 'Enter a valid date';
  if (b.effectiveFrom && !A.isYmd(b.effectiveFrom)) errors.effectiveFrom = 'Enter a valid date';
  const sids = Array.isArray(b.shiftIds) ? b.shiftIds : [];
  if (sids.length < 2 || sids.length > 12 || !sids.every(isId)) errors.shiftIds = 'Choose between 2 and 12 shifts in rotation order';
  else {
    const have = new Map((await Shift.find({ organizationId: req.org, _id: { $in: sids } }).select('active').lean()).map((s) => [String(s._id), s.active]));
    const keep = new Set((existing?.steps || []).map((s) => String(s.shift)));
    if ([...new Set(sids)].some((id) => !have.has(id) || (!have.get(id) && !keep.has(id)))) errors.shiftIds = 'Choose active shifts';
    else d.steps = sids.map((shift) => ({ shift }));
  }
  if (typeof b.active === 'boolean') d.active = b.active;
  const ids = b.employeeIds === undefined ? undefined : Array.isArray(b.employeeIds) ? [...new Set(b.employeeIds)] : null;
  if (ids === null || (ids && (ids.length > 2000 || !ids.every(isId)))) errors.employeeIds = 'Invalid employees';
  if (Object.keys(errors).length) throw bad(errors);
  let emps = [];
  if (ids?.length) {
    emps = await Employee.find({ organizationId: req.org, _id: { $in: ids }, employmentStatus: { $nin: FORMER } });
    if (emps.length !== ids.length) throw bad({ employeeIds: 'Some employees were not found or are no longer active' });
    if (req.role !== 'super_admin' && ids.includes(String(req.user.employeeId))) throw new HttpError(403, 'You cannot change your own shift. Ask another admin');
  }
  const r = existing || new ShiftRotation({ organizationId: req.org });
  const before = existing && existing.toObject();
  Object.assign(r, d);
  try { await r.save(); } catch (e) { throw e.code === 11000 ? bad({ name: 'Already exists' }) : e; }
  const changed = before ? ['name', 'unit', 'periodLength', 'startDate', 'steps', 'active'].filter((k) => !same(JSON.parse(JSON.stringify(before[k])), JSON.parse(JSON.stringify(r[k])))) : [];
  await audit(req, existing ? 'Rotation Updated' : 'Rotation Created', { detail: `Name: ${r.name}${changed.length ? `; Fields: ${changed.join(', ')}` : ''}` });
  if (ids) { // make the rotation's employees match the list: new ones follow it from the start date (or today if later); dropped ones stop today
    const from = b.effectiveFrom || (b.startDate > ctx.today ? b.startDate : ctx.today);
    if (!A.isYmd(from)) throw bad({ effectiveFrom: 'Enter a valid date' });
    const current = await onRotation(req.org, r._id, ctx.today);
    const have = new Set(current.map((e) => String(e._id)));
    for (const e of emps) if (!have.has(String(e._id))) {
      const cur = await SH.resolveOne(ctx, e, from);
      await place(req.org, e, { rotation: r._id }, from, undefined, req.user);
      await ShiftChange.create({ organizationId: req.org, employee: e._id, kind: cur.assigned ? 'changed' : 'assigned', previousLabel: await labelOn(cur), newLabel: `Rotation: ${r.name}`, effectiveFrom: new Date(from), bulk: emps.length > 1, changedBy: req.user._id, changedByName: req.user.name });
    }
    const keep = new Set(emps.map((e) => String(e._id)));
    for (const e of current.filter((x) => !keep.has(String(x._id)))) {
      const full = await Employee.findById(e._id), cur = await SH.resolveOne(ctx, full, ctx.today);
      await place(req.org, full, null, ctx.today);
      await ShiftChange.create({ organizationId: req.org, employee: e._id, kind: 'removed', previousLabel: await labelOn(cur), newLabel: `${SH.labelOf(SH.defaultShift(ctx.rules))} · default`, effectiveFrom: new Date(ctx.today), changedBy: req.user._id, changedByName: req.user.name });
    }
    if (emps.length || current.length) await audit(req, 'Bulk Shift Assignment', { detail: `Rotation: ${r.name}; Employees: ${emps.length}; From: ${from}` });
  }
  const [shifts, on] = [new Map((await Shift.find({ organizationId: req.org }).select('name code').lean()).map((s) => [String(s._id), s])), await onRotation(req.org, r._id, ctx.today)];
  return rotView(r, shifts, on);
};

router.post('/shift-rotations', can('shiftManagement'), async (req, res) => res.status(201).json(await saveRotation(req)));
router.put('/shift-rotations/:id', can('shiftManagement'), async (req, res) => {
  const r = isId(req.params.id) && (await ShiftRotation.findOne({ _id: req.params.id, organizationId: req.org }));
  if (!r) throw new HttpError(404, 'Rotation not found');
  res.json(await saveRotation(req, r));
});

// ======================================================================
// Calendar
// ======================================================================
const scopeFor = (req) => (HR.includes(req.role) ? {} : req.role === 'manager' ? { $or: [{ reportingManagerId: req.user.employeeId }, { _id: req.user.employeeId }] } : { _id: req.user.employeeId || null });

// shift cells for emps over [from, to]: what the day was worked under if attendance exists, else what the assignment/rotation gives
const schedule = async (ctx, emps, from, to) => {
  const R = await SH.loadResolver(ctx, emps, to);
  const rows = await Attendance.find({ organizationId: ctx.orgId, employee: { $in: emps.map((e) => e._id) }, date: { $gte: new Date(from), $lte: new Date(to) } }).select('employee date shift').lean();
  const worked = new Map(rows.map((a) => [`${a.employee}|${SH.ymdOf(a.date)}`, a.shift]));
  const days = []; for (let d = from; d <= to; d = SH.addDays(d, 1)) days.push(d);
  return { days, cells: emps.map((e) => days.map((ymd) => {
    const r = R.on(e, ymd), sh = worked.get(`${e._id}|${ymd}`) || r.shift;
    const off = A.isWeeklyOff(ctx, ymd, r.weeklyOff);
    return { shiftId: sh.shiftId, name: sh.name, code: sh.code, start: sh.start, end: sh.end, flexible: !!sh.flexible, overnight: !!sh.overnight, off, holiday: A.holidayName(ctx, e, ymd), rotation: r.via === 'rotation' };
  })) };
};

router.get('/shift-calendar', async (req, res) => {
  const ctx = await A.loadCtx(req.org), q = req.query;
  const view = ['day', 'week', 'month'].includes(q.view) ? q.view : 'month';
  const date = q.date || ctx.today;
  if (!A.isYmd(date)) throw bad({ date: 'Enter a valid date' });
  let from = date, to = date;
  if (view === 'week') { const off = (new Date(date).getUTCDay() - ctx.org.weekStartDay + 7) % 7; from = SH.addDays(date, -off); to = SH.addDays(from, 6); }
  if (view === 'month') { from = `${date.slice(0, 8)}01`; to = new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7), 0)).toISOString().slice(0, 10); }
  const filter = { organizationId: req.org, employmentStatus: { $nin: FORMER }, dateOfJoining: { $lte: new Date(to) }, $and: [scopeFor(req)] };
  for (const k of ['departmentId', 'locationId']) if (q[k]) { if (!isId(q[k])) throw bad({ [k]: 'Invalid' }); filter[k] = q[k]; }
  if (q.employeeId) { if (!isId(q.employeeId)) throw bad({ employeeId: 'Invalid' }); filter.$and.push({ _id: q.employeeId }); } // still inside the caller's scope
  const term = str(q.q).toLowerCase().slice(0, 100);
  if (term) filter.searchText = { $regex: esc(term) };
  const emps = await Employee.find(filter).sort({ employeeId: 1 }).limit(1000);
  const { days, cells } = await schedule(ctx, emps, from, to);
  let rows = emps.map((e, i) => ({ e, cells: cells[i] }));
  if (isId(q.shiftId)) rows = rows.filter((r) => r.cells.some((c) => String(c.shiftId || '') === q.shiftId));
  const { limit, page, skip } = paging(q, 100);
  const names = await masterNames(req.org);
  res.json({
    view, from, to, days, weekStartDay: ctx.org.weekStartDay, timezone: ctx.tz,
    items: rows.slice(skip, skip + limit).map(({ e, cells: c }) => ({ employee: { id: e._id, code: e.employeeId, name: nameOf(e), department: names.get(String(e.departmentId)), location: names.get(String(e.locationId)) }, days: c })),
    total: rows.length, page, pages: Math.max(Math.ceil(rows.length / limit), 1),
  });
});

// The caller's own shift today, the coming week, and their shift history
router.get('/my-shift', async (req, res) => {
  const ctx = await A.loadCtx(req.org), emp = await viewable(req);
  const to = SH.addDays(ctx.today, 6);
  const { days, cells } = await schedule(ctx, [emp], ctx.today, to);
  const cur = await SH.resolveOne(ctx, emp, ctx.today);
  res.json({ today: ctx.today, shift: { name: cur.shift.name, code: cur.shift.code, start: cur.shift.start, end: cur.shift.end, flexible: !!cur.shift.flexible, overnight: !!cur.shift.overnight, assigned: cur.assigned, via: cur.via, label: await labelOn(cur) }, week: days.map((d, i) => ({ date: d, ...cells[0][i] })) });
});

module.exports = router;
module.exports.place = place; // the Import Center's shift-assignment import
