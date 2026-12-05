// Attendance: check-in/out, my attendance (today, calendar, history), admin dashboard, manual changes.
// Attendance history is never deleted; there is no delete route and employees have no edit route.
const router = require('express').Router();
const { Employee, Master, Attendance, AttendancePunch, Regularization, AttendanceChange, AttendanceLock, ShiftChange, User, AttendanceIntegration, ATT_STATUSES, FORMER } = require('../models');
const { limiters } = require('../ratelimit');
const { HttpError, bad, auth, allow, can, audit, isId, esc, paging } = require('../lib');
const { requireModule } = require('../entitlements');
const A = require('../attendance');
const PC = require('../payrollConfig'); // Phase 9: payroll cut-offs apply to late attendance, leave and salary changes

router.use('/attendance', auth, requireModule('attendance'), (req, res, next) => (req.method === 'GET' ? next() : limiters.write(req, res, next)));

const HR = ['super_admin', 'hr_admin'];
const LABEL = { present: 'Present', absent: 'Absent', half_day: 'Half Day', weekly_off: 'Weekly Off', holiday: 'Holiday', leave: 'Leave', wfh: 'Work From Home', on_duty: 'On Duty', missed_punch: 'Missed Punch' };

const myEmployee = async (req) => {
  const e = req.user.employeeId && (await Employee.findOne({ _id: req.user.employeeId, organizationId: req.org }));
  if (!e) throw new HttpError(403, 'No employee profile is linked to your account');
  return e;
};
// The employee whose attendance is being viewed: yourself, or (HR/Admin: anyone; Manager: direct reports) via ?employeeId=
const viewable = async (req, id) => {
  if (!id || String(id) === String(req.user.employeeId)) return myEmployee(req);
  const e = req.role !== 'employee' && isId(id) && (await Employee.findOne({ _id: id, organizationId: req.org }));
  if (!e || !(HR.includes(req.role) || (req.role === 'manager' && String(e.reportingManagerId) === String(req.user.employeeId)))) throw new HttpError(404, 'Employee not found');
  return e;
};
const teamScope = (req) => (HR.includes(req.role) ? {} : req.role === 'manager' ? { reportingManagerId: req.user.employeeId } : { _id: null });
const nameOf = (e) => `${e.firstName} ${e.lastName}`;
const ymdParam = (v, field, ctx, { future = false } = {}) => {
  if (!A.isYmd(v)) throw bad({ [field]: 'Enter a valid date' });
  if (!future && v > ctx.today) throw bad({ [field]: 'Date cannot be in the future' });
  return v;
};

// One row in a list/calendar
const rowView = (ctx, e) => {
  const a = e.att;
  return {
    id: a?._id, date: e.ymd, status: e.status, statusLabel: LABEL[e.status], note: e.note, pending: e.pending,
    shift: a ? (a.shift.flexible ? `${a.shift.name} (flexible)` : `${a.shift.name} (${a.shift.start}–${a.shift.end})`) : undefined,
    checkIn: a?.checkIn, checkOut: a?.checkOut, totalHours: a?.totalHours, effectiveHours: a?.effectiveHours, breakHours: a?.breakHours,
    lateByMinutes: a?.lateByMinutes, earlyByMinutes: a?.earlyByMinutes, source: a?.source, remarks: a?.remarks,
  };
};

// Full detail for one day, including every punch (superseded ones too) so the history can be audited
const dayDetail = async (ctx, emp, ymd) => {
  const [entry] = await A.daysFor(ctx, [emp], ymd, ymd);
  const sh = entry?.shift || (await A.shiftFor(ctx, emp, ymd)).shift, t = A.shiftTimes(ctx, ymd, sh), r = A.rulesOf(ctx, sh);
  const out = { timezone: ctx.tz, date: ymd, status: entry?.status || null, statusLabel: LABEL[entry?.status], ...(entry && rowView(ctx, entry)),
    shift: { name: sh.name, code: sh.code, start: sh.start, end: sh.end, overnight: !!sh.overnight, flexible: !!sh.flexible, workingHours: r.fullDayHours }, expectedCheckIn: t.start, expectedCheckOut: t.end,
    graceMinutes: r.gracePeriodMinutes, locked: !!(await A.lockOf(ctx, ymd)), punches: [], regularizations: [] };
  if (entry?.att) {
    const punches = await AttendancePunch.find({ attendance: entry.att._id }).sort({ at: 1, createdAt: 1 }).lean();
    const users = new Map((await User.find({ _id: { $in: punches.flatMap((p) => [p.createdBy, p.supersededBy]).filter(Boolean) } }).select('name').lean()).map((u) => [String(u._id), u.name]));
    out.punches = punches.map((p) => ({ id: p._id, type: p.type, at: p.at, source: p.source, active: p.active, by: users.get(String(p.createdBy)), reason: p.reason,
      supersededAt: p.supersededAt, supersededBy: users.get(String(p.supersededBy)), supersedeReason: p.supersedeReason, replacedBy: p.replacedBy, replaces: p.replaces }));
  }
  const regs = await Regularization.find({ organizationId: ctx.orgId, employee: emp._id, date: A.dayDate(ymd) }).sort({ createdAt: -1 }).lean();
  out.regularizations = regs.map((r) => ({ id: r._id, type: r.type, status: r.status, reason: r.reason }));
  return out;
};

// Once a biometric / device integration is switched on and has synced successfully, the machine is the source of punches and the web button is off.
const BIOMETRIC_MSG = 'Attendance is captured by the biometric machine. Please punch on the device.';
const biometricActive = (orgId) => AttendanceIntegration.exists({ organizationId: orgId, enabled: true, lastSuccessAt: { $ne: null } });

const todayView = async (ctx, emp, device) => {
  const { state } = await A.stateOf(ctx, emp._id);
  // an open overnight session belongs to yesterday's shift date
  const open = state !== 'out' && (await AttendancePunch.findOne({ organizationId: ctx.orgId, employee: emp._id, active: true }).sort({ at: -1 }).populate('attendance', 'date'));
  const ymd = open ? A.ymdOf(open.attendance.date) : ctx.today;
  return { state, actions: A.allowedActions(state), webPunch: { allowed: !device, reason: device ? BIOMETRIC_MSG : undefined }, ...(await dayDetail(ctx, emp, ymd)) };
};

router.get('/attendance/today', async (req, res) => {
  const [ctx, emp, device] = await Promise.all([A.loadCtx(req.org), myEmployee(req), biometricActive(req.org).then(Boolean)]); // independent lookups run together
  res.json(await todayView(ctx, emp, device));
});

router.post('/attendance/punch', async (req, res) => {
  const [ctx, emp, device] = await Promise.all([A.loadCtx(req.org), myEmployee(req), biometricActive(req.org).then(Boolean)]);
  if (FORMER.includes(emp.employmentStatus)) throw new HttpError(403, 'Attendance is not available for this employee');
  if (device) throw new HttpError(409, BIOMETRIC_MSG); // enforced here, not only by the disabled button
  const action = req.body.action;
  if (!['check_in', 'break_out', 'break_in', 'check_out'].includes(action)) throw bad({ action: 'Choose a punch action' });
  // Web only for now; mobile / biometric / API integrations call attendance.punch() with their own source later.
  const { att, created } = await A.punch(ctx, emp, action, { source: 'web', userId: req.user._id });
  const d = `Date: ${A.ymdOf(att.date)}`;
  if (created) await audit(req, 'Attendance Created', { employee: emp, detail: d });
  await audit(req, A.ACTION_LABEL[action], { employee: emp, detail: d });
  res.status(created ? 201 : 200).json(await todayView(ctx, emp, false));
});

router.get('/attendance/day', async (req, res) => {
  const ctx = await A.loadCtx(req.org);
  res.json(await dayDetail(ctx, await viewable(req, req.query.employeeId), ymdParam(req.query.date, 'date', ctx, { future: true })));
});

router.get('/attendance/calendar', async (req, res) => {
  const ctx = await A.loadCtx(req.org), emp = await viewable(req, req.query.employeeId);
  const month = String(req.query.month || ctx.today.slice(0, 7));
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw bad({ month: 'Use YYYY-MM' });
  const last = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 0)).toISOString().slice(0, 10);
  const days = (await A.daysFor(ctx, [emp], `${month}-01`, last)).map((e) => rowView(ctx, e));
  const summary = {};
  for (const d of days) summary[d.status] = (summary[d.status] || 0) + 1;
  res.json({ timezone: ctx.tz, month, weekStartDay: ctx.org.weekStartDay, days, summary });
});

router.get('/attendance/history', async (req, res) => {
  const ctx = await A.loadCtx(req.org), emp = await viewable(req, req.query.employeeId);
  const to = req.query.to ? ymdParam(req.query.to, 'to', ctx) : ctx.today;
  const from = req.query.from ? ymdParam(req.query.from, 'from', ctx) : A.addDays(to, -29);
  if (from > to) throw bad({ from: 'Must be on or before the end date' });
  if (Date.parse(to) - Date.parse(from) > 366 * 864e5) throw bad({ from: 'Choose a range of one year or less' });
  let rows = (await A.daysFor(ctx, [emp], from, to)).map((e) => rowView(ctx, e)).reverse();
  if (ATT_STATUSES.includes(req.query.status)) rows = rows.filter((r) => r.status === req.query.status);
  const q = String(req.query.q || '').trim().toLowerCase().slice(0, 100);
  if (q) rows = rows.filter((r) => [r.date, r.statusLabel, r.note, r.remarks, r.shift, r.source].filter(Boolean).join(' ').toLowerCase().includes(q));
  const { limit, page, skip } = paging(req.query);
  res.json({ timezone: ctx.tz, items: rows.slice(skip, skip + limit), total: rows.length, page, pages: Math.max(Math.ceil(rows.length / limit), 1) });
});

// ---------- admin / manager ----------
const teamDay = async (req, ctx) => {
  const date = req.query.date ? ymdParam(req.query.date, 'date', ctx) : ctx.today;
  const emps = await Employee.find({ organizationId: req.org, employmentStatus: { $nin: FORMER }, ...teamScope(req) }).sort({ employeeId: 1 }).lean();
  return { date, emps, entries: await A.daysFor(ctx, emps, date, date) };
};
const staff = allow('super_admin', 'hr_admin', 'manager');

router.get('/attendance/dashboard', staff, async (req, res) => {
  const ctx = await A.loadCtx(req.org), { date, emps, entries } = await teamDay(req, ctx);
  const n = (s) => entries.filter((e) => e.status === s).length;
  res.json({ timezone: ctx.tz, date, totalEmployees: emps.length, present: n('present'), absent: n('absent'), late: entries.filter((e) => e.att?.lateByMinutes > 0).length,
    halfDay: n('half_day'), onLeave: n('leave'), wfh: n('wfh'), onDuty: n('on_duty'), missingPunches: n('missed_punch'), weeklyOff: n('weekly_off'), holiday: n('holiday') });
});

router.get('/attendance/employees', staff, async (req, res) => {
  const ctx = await A.loadCtx(req.org), { date, emps, entries } = await teamDay(req, ctx);
  const depts = new Map((await Master.find({ organizationId: req.org, kind: 'department' }).select('name').lean()).map((d) => [String(d._id), d.name]));
  let rows = entries.map((e) => ({ ...rowView(ctx, e), employee: { id: e.emp._id, code: e.emp.employeeId, name: nameOf(e.emp), department: depts.get(String(e.emp.departmentId)) } }));
  if (req.query.status === 'late') rows = rows.filter((r) => r.lateByMinutes > 0);
  else if (ATT_STATUSES.includes(req.query.status)) rows = rows.filter((r) => r.status === req.query.status);
  const q = String(req.query.q || '').trim().toLowerCase().slice(0, 100);
  if (q) rows = rows.filter((r) => `${r.employee.code} ${r.employee.name}`.toLowerCase().includes(q));
  const { limit, page, skip } = paging(req.query);
  res.json({ timezone: ctx.tz, date, items: rows.slice(skip, skip + limit), total: rows.length, page, pages: Math.max(Math.ceil(rows.length / limit), 1), employeesInScope: emps.length });
});

// HR/Admin correct a day directly. Punch times are superseded, never overwritten; status can be set (e.g. WFH, On Duty) or cleared with "auto".
// Shared with the Import Center (bulk attendance import), which passes each row as `b`.
const manualChange = async (req, b) => {
  const ctx = await A.loadCtx(req.org), errors = {};
  const emp = isId(b.employeeId) && (await Employee.findOne({ _id: b.employeeId, organizationId: req.org }));
  if (!emp) errors.employeeId = 'Choose an employee';
  if (!A.isYmd(b.date) || b.date > ctx.today) errors.date = 'Enter a valid date that is not in the future';
  else if (emp && A.ymdOf(emp.dateOfJoining) > b.date) errors.date = 'Before the employee joined';
  if (b.status !== undefined && b.status !== 'auto' && !ATT_STATUSES.includes(b.status)) errors.status = 'Choose a status';
  for (const k of ['checkIn', 'checkOut']) if (b[k] && !A.isHm(b[k])) errors[k] = 'Use HH:MM (24-hour)';
  const reason = String(b.reason || '').trim().slice(0, 300);
  if (!reason) errors.reason = 'A reason is required';
  if (!b.status && !b.checkIn && !b.checkOut) errors.status = 'Change the status or a punch time';
  if (Object.keys(errors).length) throw bad(errors);
  if (String(emp._id) === String(req.user.employeeId) && req.role !== 'super_admin') throw new HttpError(403, 'Ask another admin to change your own attendance');

  await A.assertUnlocked(ctx, b.date);
  const cutoffWarning = await PC.lateChangeOn(req, b.date, 'attendance', { employee: emp }); // Phase 9 payroll cut-off: warn, block, or Super Admin override
  const times = A.requestedTimes(ctx, b.date, b.checkIn, b.checkOut, await A.shiftOn(ctx, emp, b.date));
  const [prev] = await A.daysFor(ctx, [emp], b.date, b.date);
  const [att, created] = await A.rowFor(ctx, emp, b.date, 'manual');
  if (created) await audit(req, 'Attendance Created', { employee: emp, detail: `Date: ${b.date}` });
  const before = A.snapshot(ctx, att, prev?.status);
  await A.applyTimes(ctx, att, times, { userId: req.user._id, reason });
  if (b.status) att.statusOverride = b.status === 'auto' ? undefined : b.status;
  if (typeof b.remarks === 'string') att.remarks = b.remarks.trim().slice(0, 300) || undefined;
  await A.refresh(ctx, att);
  const [now] = await A.daysFor(ctx, [emp], b.date, b.date);
  await A.logChange(ctx, emp, b.date, 'manual', before, A.snapshot(ctx, att, now.status), { user: req.user, reason });
  await audit(req, 'Manual Attendance Change', { employee: emp, detail: `Date: ${b.date}; Fields: ${['status', 'checkIn', 'checkOut', 'remarks'].filter((k) => b[k]).join(', ')}` });
  return { ctx, emp, cutoffWarning };
};
router.post('/attendance/manual', allow(...HR), async (req, res) => {
  const { ctx, emp, cutoffWarning } = await manualChange(req, req.body);
  res.json({ ...(await dayDetail(ctx, emp, req.body.date)), cutoffWarning });
});

// ---------- attendance lock (HR/Admin) ----------
// A locked date (YYYY-MM-DD) or month (YYYY-MM) cannot be changed by anyone - punches, manual edits and regularizations are refused - until it is unlocked.
const lockView = (l) => ({ id: l._id, scope: l.scope, key: l.key, active: l.active, reason: l.reason, lockedBy: l.lockedByName, lockedAt: l.lockedAt, unlockedBy: l.unlockedByName, unlockedAt: l.unlockedAt, unlockReason: l.unlockReason });

router.get('/attendance/locks', can('attendanceLock'), async (req, res) => {
  const filter = { organizationId: req.org };
  if (req.query.status === 'locked' || req.query.status === 'unlocked') filter.active = req.query.status === 'locked';
  const { limit, page, skip } = paging(req.query);
  const [items, total] = await Promise.all([AttendanceLock.find(filter).sort({ lockedAt: -1 }).skip(skip).limit(limit).lean(), AttendanceLock.countDocuments(filter)]);
  res.json({ items: items.map(lockView), total, page, pages: Math.max(Math.ceil(total / limit), 1) });
});

router.post('/attendance/locks', can('attendanceLock'), async (req, res) => {
  const ctx = await A.loadCtx(req.org), b = req.body, errors = {};
  const month = b.scope === 'month';
  if (!['date', 'month'].includes(b.scope)) errors.scope = 'Choose a date or a month';
  const key = month ? b.month : b.date;
  if (month ? !(/^\d{4}-(0[1-9]|1[0-2])$/.test(key) && key <= ctx.today.slice(0, 7)) : !(A.isYmd(key) && key <= ctx.today)) errors[month ? 'month' : 'date'] = month ? 'Choose a month that is not in the future' : 'Choose a date that is not in the future';
  const reason = String(b.reason || '').trim().slice(0, 300);
  if (!reason) errors.reason = 'A reason is required';
  if (Object.keys(errors).length) throw bad(errors);
  if (await A.lockOf(ctx, month ? `${key}-01` : key)) throw new HttpError(409, 'That period is already locked');
  let l;
  try { l = await AttendanceLock.create({ organizationId: req.org, scope: b.scope, key, reason, lockedBy: req.user._id, lockedByName: req.user.name }); } catch (e) { throw e.code === 11000 ? new HttpError(409, 'That period is already locked') : e; }
  await audit(req, 'Attendance Locked', { detail: `Scope: ${b.scope}; Period: ${key}` });
  res.status(201).json(lockView(l));
});

router.post('/attendance/locks/:id/unlock', can('attendanceLock'), async (req, res) => {
  const l = isId(req.params.id) && (await AttendanceLock.findOne({ _id: req.params.id, organizationId: req.org }));
  if (!l) throw new HttpError(404, 'Lock not found');
  const reason = String(req.body.reason || '').trim().slice(0, 300);
  if (!reason) throw bad({ reason: 'A reason is required' });
  if (!l.active) throw new HttpError(409, 'This period is already unlocked');
  Object.assign(l, { active: false, unlockedBy: req.user._id, unlockedByName: req.user.name, unlockedAt: new Date(), unlockReason: reason });
  await l.save();
  await audit(req, 'Attendance Unlocked', { detail: `Scope: ${l.scope}; Period: ${l.key}` });
  res.json(lockView(l));
});

// ---------- change log for one employee (HR/Admin) ----------
// Everything that happened to the attendance of a period: the original punches, manual changes, regularizations, shift changes and status changes - who and when.
router.get('/attendance/change-log', can('attendanceManage'), async (req, res) => {
  if (!isId(req.query.employeeId)) throw bad({ employeeId: 'Choose an employee' });
  const ctx = await A.loadCtx(req.org), emp = await viewable(req, req.query.employeeId);
  const to = req.query.to ? ymdParam(req.query.to, 'to', ctx) : ctx.today;
  const from = req.query.from ? ymdParam(req.query.from, 'from', ctx) : A.addDays(to, -29);
  if (from > to) throw bad({ from: 'Must be on or before the end date' });
  if (Date.parse(to) - Date.parse(from) > 366 * 864e5) throw bad({ from: 'Choose a range of one year or less' });
  const range = { $gte: A.dayDate(from), $lte: A.dayDate(to) }, org = req.org;
  const [rows, changes, regs, shifts] = await Promise.all([
    Attendance.find({ organizationId: org, employee: emp._id, date: range }).select('_id date').lean(),
    AttendanceChange.find({ organizationId: org, employee: emp._id, date: range }).lean(),
    Regularization.find({ organizationId: org, employee: emp._id, date: range }).lean(),
    ShiftChange.find({ organizationId: org, employee: emp._id, effectiveFrom: range }).lean(),
  ]);
  const dateOf = new Map(rows.map((r) => [String(r._id), A.ymdOf(r.date)]));
  const punches = await AttendancePunch.find({ attendance: { $in: rows.map((r) => r._id) }, replaces: null }).lean(); // corrections appear as the manual / regularization entries
  const users = new Map((await User.find({ _id: { $in: punches.map((p) => p.createdBy).filter(Boolean) } }).select('name').lean()).map((u) => [String(u._id), u.name]));
  const PT = { in: 'Check-in', break_out: 'Break out', break_in: 'Break in', out: 'Check-out' };
  const items = [
    ...punches.map((p) => ({ kind: 'punch', date: dateOf.get(String(p.attendance)), at: p.createdAt, title: `${PT[p.type]} ${p.source === 'manual' ? 'added manually' : 'recorded'}`, time: p.at, source: p.source, by: users.get(String(p.createdBy)), reason: p.reason, superseded: !p.active ? { at: p.supersededAt, reason: p.supersedeReason } : undefined })),
    ...changes.map((c) => ({ kind: c.kind, date: A.ymdOf(c.date), at: c.at, title: c.kind === 'manual' ? 'Manual change' : 'Regularization applied', by: c.byName, reason: c.reason, changes: c.changes, statusChanged: c.changes.some((x) => x.field === 'status') })),
    ...regs.flatMap((r) => [
      { kind: 'regularization', date: A.ymdOf(r.date), at: r.createdAt, title: 'Regularization requested', by: nameOf(emp), reason: r.reason },
      ...r.levels.filter((l) => l.actedAt).map((l) => ({ kind: 'regularization', date: A.ymdOf(r.date), at: l.actedAt, title: `Regularization ${l.status} (level ${l.sequence})`, by: l.actedByName, reason: l.comment })),
    ]),
    ...shifts.map((c) => ({ kind: 'shift', date: A.ymdOf(c.effectiveFrom), at: c.changedAt, title: c.kind === 'removed' ? 'Shift removed' : c.kind === 'assigned' ? 'Shift assigned' : 'Shift changed', by: c.changedByName, reason: c.remark, previous: c.previousLabel, next: c.newLabel })),
  ].sort((a, b) => b.at - a.at);
  const { limit, page, skip } = paging(req.query, 100);
  res.json({ timezone: ctx.tz, from, to, items: items.slice(skip, skip + limit), total: items.length, page, pages: Math.max(Math.ceil(items.length / limit), 1) });
});

module.exports = router;
module.exports.manualChange = manualChange;
