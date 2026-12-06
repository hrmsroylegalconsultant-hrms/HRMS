const router = require('express').Router();
const bcrypt = require('bcryptjs');
const { Organization, Employee, Master, HolidayCalendar, User, Session, AuditLog, Notification } = require('../models');
const SEC = require('../security');
const { HttpError, bad, auth, allow, audit, isId, esc, paging } = require('../lib');
const { getEntitlements } = require('../entitlements');

router.use(auth);
const ADMIN = ['super_admin', 'hr_admin'];

// ---------- organization settings ----------
const DATE_FORMATS = ['DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD', 'DD MMM YYYY'];
const validZone = (z) => { try { new Intl.DateTimeFormat('en', { timeZone: z }); return true; } catch { return false; } };
const int = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
// not .lean(): hydration fills the Phase 2 defaults for organizations created before they existed
router.get('/org', allow(...ADMIN), async (req, res) => res.json((await Organization.findById(req.org).select('-__v')).toJSON()));
router.put('/org', allow('super_admin'), async (req, res) => {
  const org = await Organization.findById(req.org);
  const b = req.body, errors = {}, changed = [];
  for (const k of ['name', 'country', 'currency', 'timezone']) if (b[k] !== undefined) {
    const v = String(b[k]).trim();
    if (!v) errors[k] = 'Required'; else if (v !== org[k]) { org[k] = v; changed.push(k); }
  }
  if (b.code !== undefined && b.code !== org.code) {
    if (!/^[A-Z]{2,6}$/.test(b.code)) errors.code = '2-6 capital letters';
    else if (await Employee.exists({ organizationId: org._id })) errors.code = 'Locked: employees already have IDs with this code';
    else { org.code = b.code; changed.push('code'); }
  }
  if (b.logo !== undefined && b.logo !== org.logo) {
    if (b.logo && (!/^data:image\/(png|jpe?g|webp|svg\+xml);base64,/.test(b.logo) || b.logo.length > 400_000)) errors.logo = 'Logo must be an image under ~300KB';
    else { org.logo = b.logo || undefined; changed.push('logo'); }
  }
  if (b.currency !== undefined && !/^[A-Z]{3}$/.test(String(b.currency).trim())) errors.currency = '3-letter currency code, e.g. INR';
  if (b.timezone !== undefined && !validZone(String(b.timezone).trim())) errors.timezone = 'Unknown timezone, e.g. Asia/Kolkata';
  const set = (k, ok, msg, v = b[k]) => { if (b[k] === undefined) return; if (!ok) errors[k] = msg; else if (JSON.stringify(v) !== JSON.stringify(org[k])) { org[k] = v; changed.push(k); } };
  set('financialYearStartMonth', int(b.financialYearStartMonth, 1, 12), 'Choose a month');
  set('dateFormat', DATE_FORMATS.includes(b.dateFormat), 'Choose a date format');
  set('timeFormat', ['12h', '24h'].includes(b.timeFormat), 'Choose 12-hour or 24-hour');
  set('weekStartDay', int(b.weekStartDay, 0, 6), 'Choose a day');
  set('defaultWorkingDays', Array.isArray(b.defaultWorkingDays) && b.defaultWorkingDays.length > 0 && new Set(b.defaultWorkingDays).size === b.defaultWorkingDays.length && b.defaultWorkingDays.every((d) => int(d, 0, 6)), 'Choose at least one working day', [...(b.defaultWorkingDays || [])].sort());
  if (b.defaultHolidayCalendarId !== undefined) {
    const id = b.defaultHolidayCalendarId || undefined;
    if (id && !(isId(id) && (await HolidayCalendar.exists({ _id: id, organizationId: req.org, active: true })))) errors.defaultHolidayCalendarId = 'Choose an active calendar';
    else if (String(id ?? '') !== String(org.defaultHolidayCalendarId ?? '')) { org.defaultHolidayCalendarId = id; changed.push('defaultHolidayCalendarId'); }
  }
  if (Object.keys(errors).length) throw bad(errors);
  await org.save();
  if (changed.length) await audit(req, 'Organization Settings Updated', { detail: `Fields: ${changed.join(', ')}` });
  res.json(org);
});

// ---------- users ----------
const userView = (u) => ({ id: u._id, name: u.name, email: u.email, role: u.role, status: u.status, isPrimary: u.isPrimary, totpEnabled: !!u.totpEnabled, lastLoginAt: u.lastLoginAt, employeeId: u.employeeId });
const ROLES = ['super_admin', 'hr_admin', 'manager', 'employee', 'hiring_manager', 'recruiter'];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

router.get('/users', allow('super_admin'), async (req, res) => {
  const { q } = req.query;
  const filter = { organizationId: req.org };
  if (q) { const r = { $regex: esc(String(q).slice(0, 100)), $options: 'i' }; filter.$or = [{ name: r }, { email: r }]; }
  const { limit, page, skip } = paging(req.query);
  const [items, total] = await Promise.all([User.find(filter).sort({ name: 1 }).skip(skip).limit(limit).lean(), User.countDocuments(filter)]);
  res.json({ items: items.map((u) => ({ ...userView(u), id: u._id })), total, page, pages: Math.max(Math.ceil(total / limit), 1) });
});

router.post('/users', allow('super_admin'), async (req, res) => {
  const { name, role, password } = req.body, errors = {};
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!String(name || '').trim()) errors.name = 'Required';
  if (!EMAIL.test(email)) errors.email = 'Invalid email';
  if (!ROLES.includes(role)) errors.role = 'Invalid role';
  if (role === 'super_admin') errors.role = 'There is only one primary Super Admin';
  const why = SEC.problem(password, await SEC.get(req.org));
  if (why) errors.password = why;
  if (req.body.employeeId && !(isId(req.body.employeeId) && (await Employee.exists({ _id: req.body.employeeId, organizationId: req.org })))) errors.employeeId = 'Invalid employee';
  if (Object.keys(errors).length) throw bad(errors);
  if (await User.exists({ organizationId: req.org, email })) throw bad({ email: 'Already in use' });
  const u = await User.create({ organizationId: req.org, name: name.trim(), email, role, employeeId: req.body.employeeId || undefined, passwordHash: await bcrypt.hash(password, 10) });
  await audit(req, 'User Created', { detail: `Role: ${role}` });
  res.status(201).json(userView(u));
});

const target = async (req) => {
  const u = isId(req.params.id) && (await User.findOne({ _id: req.params.id, organizationId: req.org }));
  if (!u) throw new HttpError(404, 'User not found');
  return u;
};

router.put('/users/:id', allow('super_admin'), async (req, res) => {
  const u = await target(req);
  const errors = {}, changed = [];
  if (req.body.name !== undefined) { const n = String(req.body.name).trim(); if (!n) errors.name = 'Required'; else if (n !== u.name) { u.name = n; changed.push('name'); } }
  if (req.body.email !== undefined) {
    const e = String(req.body.email).trim().toLowerCase();
    if (!EMAIL.test(e)) errors.email = 'Invalid email';
    else if (e !== u.email) { if (await User.exists({ organizationId: req.org, email: e })) errors.email = 'Already in use'; else { u.email = e; changed.push('email'); } }
  }
  if (Object.keys(errors).length) throw bad(errors);
  await u.save();
  if (changed.length) await audit(req, 'User Updated', { detail: `Fields: ${changed.join(', ')}` });
  res.json(userView(u));
});

router.post('/users/:id/role', allow('super_admin'), async (req, res) => {
  const u = await target(req);
  if (!ROLES.includes(req.body.role)) throw bad({ role: 'Invalid role' });
  if (u.isPrimary) throw new HttpError(409, 'The primary Super Admin role cannot be changed');
  if (req.body.role === 'super_admin') throw new HttpError(409, 'There is only one primary Super Admin');
  const from = u.role;
  u.role = req.body.role;
  await u.save();
  await audit(req, 'Role Changed', { detail: `${from} -> ${u.role}` });
  res.json(userView(u));
});

router.post('/users/:id/status', allow('super_admin'), async (req, res) => {
  const u = await target(req);
  if (!['active', 'inactive'].includes(req.body.status)) throw bad({ status: 'Invalid' });
  if (req.body.status === 'inactive' && (u.isPrimary || String(u._id) === String(req.user._id))) throw new HttpError(409, 'This account cannot be deactivated');
  u.status = req.body.status;
  await u.save();
  if (u.status === 'inactive') await Session.deleteMany({ userId: u._id });
  await audit(req, 'User Updated', { detail: `Status: ${u.status}` });
  res.json(userView(u));
});

router.post('/users/:id/reset-2fa', allow('super_admin'), async (req, res) => {
  const u = await target(req);
  u.totpEnabled = false;
  u.totpSecretEnc = undefined;
  u.totpPendingEnc = undefined;
  await u.save();
  await Session.deleteMany({ userId: u._id });
  await audit(req, '2FA Reset', { detail: `User: ${u.email}` });
  res.json(userView(u));
});

// ---------- audit logs ----------
router.get('/audit', allow(...ADMIN), async (req, res) => {
  const { q, action } = req.query;
  const filter = { organizationId: req.org };
  if (action) filter.action = String(action);
  if (q) { const r = { $regex: esc(String(q).slice(0, 100)), $options: 'i' }; filter.$or = [{ userName: r }, { employeeName: r }, { employeeCode: r }]; }
  const { limit, page, skip } = paging(req.query);
  const [items, total, actions] = await Promise.all([
    AuditLog.find(filter).sort({ at: -1 }).skip(skip).limit(limit).lean(), AuditLog.countDocuments(filter), AuditLog.distinct('action', { organizationId: req.org }),
  ]);
  res.json({ items: items.map((a) => ({ id: a._id, user: a.userName, employee: a.employeeCode ? `${a.employeeCode} - ${a.employeeName}` : null, action: a.action, detail: a.detail, period: a.payrollMonth, reason: req.role === 'super_admin' ? a.reason : undefined, at: a.at })), total, page, pages: Math.max(Math.ceil(total / limit), 1), actions: actions.sort() });
});

// ---------- notifications ----------
const mine = (req) => ({ organizationId: req.org, $or: [{ userId: req.user._id }, ...(ADMIN.includes(req.role) ? [{ audience: 'admins' }] : [])] });
router.get('/notifications', async (req, res) => {
  res.json(await Notification.find(mine(req)).sort({ at: -1 }).limit(50).lean());
});
router.post('/notifications/read-all', async (req, res) => {
  await Notification.updateMany({ ...mine(req), read: false }, { read: true });
  res.json({ ok: true });
});

// ---------- small indicators on the home tiles (real counts; each only for roles that may see them; all fetched together) ----------
router.get('/dashboard/summary', async (req, res) => {
  const { LeaveRequest, PayrollPeriod } = require('../models');
  const { JobRequisition } = require('../recruitmentModels');
  const { OnboardingTask } = require('../onboardingModels');
  const { PERMISSIONS } = require('../lib');
  const employee = req.role === 'employee';
  const scope = req.role === 'manager' ? { $or: [{ reportingManagerId: req.user.employeeId }, { _id: req.user.employeeId }] } : {};
  const recruiting = PERMISSIONS.recruitmentView.includes(req.role) && !['manager'].includes(req.role);
  const staffIds = !employee && req.role !== 'super_admin' && req.role !== 'hr_admin' ? (await Employee.find({ organizationId: req.org, ...scope }).select('_id').lean()).map((s) => s._id) : null;
  const leaveFilter = { organizationId: req.org, status: 'pending', ...(employee ? { employee: req.user.employeeId } : staffIds ? { employee: { $in: staffIds } } : {}) };
  const ent = await getEntitlements(req.org);
  const [employees, leavePending, open, awaiting, period, tasks] = await Promise.all([
    employee ? null : Employee.countDocuments({ organizationId: req.org, ...scope, employmentStatus: { $nin: ['inactive', 'resigned', 'terminated'] } }),
    ent.leave && (req.user.employeeId || !employee) ? LeaveRequest.countDocuments(leaveFilter) : null,
    ent.recruitment && recruiting ? JobRequisition.countDocuments({ organizationId: req.org, status: 'published' }) : null,
    ent.recruitment && recruiting ? JobRequisition.countDocuments({ organizationId: req.org, status: 'pending_approval' }) : null,
    ent.payroll && req.role === 'super_admin' ? PayrollPeriod.findOne({ organizationId: req.org, status: { $ne: 'cancelled' } }).sort({ payrollMonth: -1 }).select('payrollMonth status').lean() : null,
    ent.onboarding ? OnboardingTask.countDocuments({ organizationId: req.org, assigneeUserIds: req.user._id, status: 'pending' }) : null,
  ]);
  res.json({ employees, leavePending, requisitionsOpen: open, requisitionsAwaiting: awaiting, payroll: period ? { month: period.payrollMonth, status: period.status } : null, myTasks: tasks, entitlements: ent });
});

// ---------- dashboards (real data only) ----------
router.get('/dashboard', async (req, res) => {
  const notifications = await Notification.find(mine(req)).sort({ at: -1 }).limit(5).lean();
  if (req.role === 'employee') {
    const e = req.user.employeeId && (await Employee.findById(req.user.employeeId).lean());
    return res.json({ kind: 'employee', name: e ? `${e.firstName} ${e.lastName}` : req.user.name, employeeId: e?.employeeId, notifications });
  }
  const scope = req.role === 'manager' ? { $or: [{ reportingManagerId: req.user.employeeId }, { _id: req.user.employeeId }] } : {};
  const base = { organizationId: req.org, ...scope };
  const [total, byStatus, byDept, recent, names, activity] = await Promise.all([
    Employee.countDocuments(base),
    Employee.aggregate([{ $match: base }, { $group: { _id: '$employmentStatus', n: { $sum: 1 } } }]),
    Employee.aggregate([{ $match: base }, { $group: { _id: '$departmentId', n: { $sum: 1 } } }, { $sort: { n: -1 } }]),
    Employee.find(base).sort({ createdAt: -1 }).limit(5).select('employeeId firstName lastName dateOfJoining departmentId profilePicture').lean(),
    Master.find({ organizationId: req.org }).select('name').lean(),
    ADMIN.includes(req.role) ? AuditLog.find({ organizationId: req.org }).sort({ at: -1 }).limit(8).lean() : [],
  ]);
  const nm = new Map(names.map((m) => [String(m._id), m.name]));
  res.json({
    kind: 'admin', total,
    byStatus: Object.fromEntries(byStatus.map((s) => [s._id, s.n])),
    byDepartment: byDept.map((d) => ({ name: nm.get(String(d._id)) || 'Unassigned', count: d.n })),
    recentEmployees: recent.map((e) => ({ id: e._id, employeeId: e.employeeId, name: `${e.firstName} ${e.lastName}`, department: nm.get(String(e.departmentId)), dateOfJoining: e.dateOfJoining, profilePicture: e.profilePicture })),
    recentActivity: activity.map((a) => ({ id: a._id, user: a.userName, action: a.action, employee: a.employeeCode, at: a.at })),
    notifications,
  });
});

module.exports = router;
