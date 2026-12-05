// Leave management: policies, balances and the ledger, applying, approval, cancellation, calendar, adjustments, accrual and carry forward.
// Balances change only through leave.js post() (every change has a LeaveTransaction); leave history is never deleted - requests are cancelled, not removed.
const express = require('express');
const router = express.Router();
const { Employee, Master, ApprovalWorkflow, LeaveType, LeavePolicy, LeaveRequest, LeaveBalance, LeaveTransaction, LeaveRecord, AttendanceLock, Counter, FORMER } = require('../models');
const { limiters } = require('../ratelimit');
const { HttpError, bad, auth, allow, can, audit, isId, paging } = require('../lib');
const { requireModule } = require('../entitlements');
const storage = require('../storage');
const A = require('../attendance');
const PC = require('../payrollConfig'); // Phase 9: payroll cut-offs apply to late attendance, leave and salary changes
const AP = require('../approval');
const L = require('../leave');
const { HR } = AP;

router.use('/leave', auth, requireModule('leave'), (req, res, next) => (req.method === 'GET' ? next() : limiters.write(req, res, next)), express.json({ limit: '8mb' }));

const ACTIVE = ['active', 'probation', 'notice_period']; // statuses that may apply for leave
const fail = (message, field = 'leaveTypeId') => new HttpError(400, message, { [field]: message });
const nameOf = (e) => `${e.firstName} ${e.lastName}`;
const empView = (e) => ({ id: e._id, code: e.employeeId, name: nameOf(e) });
const TXN_LABEL = { opening: 'Opening Balance', accrual: 'Accrual', leave_pending: 'Leave Pending', leave_released: 'Leave Released', leave_used: 'Leave Used', leave_cancelled: 'Leave Cancelled', adjustment: 'Adjustment', carry_forward: 'Carry Forward', encashment: 'Encashment', expiry: 'Expiry' };
const text = (v, max) => String(v ?? '').trim().slice(0, max);
const day = (ymd) => A.dayDate(ymd);

const myEmployee = async (req) => {
  const e = req.user.employeeId && (await Employee.findOne({ _id: req.user.employeeId, organizationId: req.org }));
  if (!e) throw new HttpError(403, 'No employee profile is linked to your account');
  return e;
};
// Whose leave data is being viewed: yourself, or (HR/Admin: anyone; Manager: direct reports) via employeeId
const viewable = async (req, id) => {
  if (!id || String(id) === String(req.user.employeeId)) return myEmployee(req);
  const e = req.role !== 'employee' && isId(id) && (await Employee.findOne({ _id: id, organizationId: req.org }));
  if (!e || !(HR.includes(req.role) || (req.role === 'manager' && String(e.reportingManagerId) === String(req.user.employeeId)))) throw new HttpError(404, 'Employee not found');
  return e;
};
const teamScope = (req) => (HR.includes(req.role) ? {} : req.role === 'manager' ? { $or: [{ reportingManagerId: req.user.employeeId }, { _id: req.user.employeeId }] } : { _id: req.user.employeeId });
const staff = allow('super_admin', 'hr_admin', 'manager');
const yearParam = (v, ctx) => {
  if (v === undefined || v === '') return +ctx.today.slice(0, 4);
  const y = Number(v);
  if (!Number.isInteger(y) || y < 2000 || y > 2100) throw bad({ year: 'Enter a valid year' });
  return y;
};
const ymdParam = (v, field) => { if (!A.isYmd(v)) throw bad({ [field]: 'Enter a valid date' }); return v; };

// A leave on a locked attendance period cannot be created, approved or cancelled until HR unlocks it.
const assertDatesUnlocked = async (ctx, ymds) => {
  const keys = [...new Set(ymds.flatMap((d) => [d, d.slice(0, 7)]))];
  const lock = await AttendanceLock.findOne({ organizationId: ctx.orgId, active: true, key: { $in: keys } }).lean();
  if (lock) throw new HttpError(423, `Attendance for ${lock.key} is locked. HR/Admin must unlock it before leave can be changed`);
};

const readAttachment = (a) => {
  if (!a) return null;
  const buf = typeof a.data === 'string' ? Buffer.from(a.data, 'base64') : null;
  const kind = buf?.length && storage.sniff(buf);
  if (!buf?.length) throw fail('The file is empty', 'attachment');
  if (buf.length > storage.MAX_BYTES) throw fail('File must be 5 MB or smaller', 'attachment');
  if (!kind) throw fail('Only PDF, PNG, JPG or WebP files are allowed', 'attachment');
  return { buf, name: `${String(a.name || 'attachment').replace(/\.[^.]*$/, '').replace(/[^\w -]/g, '_').trim().slice(0, 80) || 'attachment'}.${kind[1]}`, mime: kind[0], size: buf.length };
};

// ======================================================================
// Applying
// ======================================================================
// Works out and validates a request. `draft` only checks what is needed to compute the days; everything else is checked on submit.
// -> { rule, year, from, to, half, session, calc }
const prepare = async (ctx, emp, b, { excludeId, draft, hasAttachment } = {}) => {
  if (!ACTIVE.includes(emp.employmentStatus)) throw fail('Leave cannot be applied for an employee who is not active', 'employeeId');
  if (!isId(b.leaveTypeId)) throw fail('Choose a leave type');
  const rule = (await L.loadRules(ctx.orgId, emp)).get(String(b.leaveTypeId));
  if (!rule) throw fail('That leave type is not available to this employee');
  const from = b.from, to = b.to;
  if (!A.isYmd(from)) throw fail('Choose a valid from date', 'from');
  if (!A.isYmd(to)) throw fail('Choose a valid to date', 'to');
  if (to < from) throw fail('The to date cannot be before the from date', 'to');
  if (from < A.ymdOf(emp.dateOfJoining)) throw fail('Leave cannot start before the joining date', 'from');
  if (Date.parse(to) - Date.parse(from) > 365 * 864e5 || L.yearOf(from) !== L.yearOf(to)) throw fail('A request cannot span two leave years. Apply separately for each year', 'to');
  const half = b.halfDay === true;
  if (half && !rule.type.allowHalfDay) throw fail(`${rule.type.name} cannot be taken as a half day`, 'halfDay');
  if (half && from !== to) throw fail('A half day can only be taken on a single date', 'halfDay');
  const session = half ? (b.halfDaySession === 'second' ? 'second' : 'first') : undefined;
  const msg = L.ineligible(emp, rule, from);
  if (msg) throw fail(msg);
  const calc = await L.countDays(ctx, emp, rule, from, to, half);
  if (!calc.days) throw fail('The selected dates are all holidays or weekly offs, so there is no leave to take', 'from');
  const year = L.yearOf(from), t = rule.type;
  if (draft) return { rule, year, from, to, half, session, calc };
  if (calc.days < (t.minDays || 0.5)) throw fail(`${t.name} must be at least ${t.minDays || 0.5} day(s) per request`, 'to');
  if (t.maxDays > 0 && calc.days > t.maxDays) throw fail(`${t.name} cannot exceed ${t.maxDays} day(s) per request`, 'to');
  // overlap: any counted day already taken by a pending or approved request (a morning and an afternoon half day on one date do not clash)
  const taken = new Set(calc.dates.map((d) => d.date));
  const others = await LeaveRequest.find({ organizationId: ctx.orgId, employee: emp._id, status: { $in: ['pending', 'approved'] }, _id: { $ne: excludeId }, fromDate: { $lte: day(to) }, toDate: { $gte: day(from) } }).lean();
  for (const o of others) {
    const clash = o.dates.some((d) => taken.has(A.ymdOf(d.date)) && !(o.halfDay && half && o.halfDaySession !== session));
    if (clash) throw fail(o.status === 'approved' ? `You already have approved leave (${o.requestNo}) that overlaps these dates` : `You already have a pending request (${o.requestNo}) that overlaps these dates`, 'from');
  }
  if (await LeaveRecord.exists({ organizationId: ctx.orgId, employee: emp._id, date: { $in: [...taken].map(day) } })) throw fail('Leave has already been recorded on one of these dates', 'from');
  if (t.requiresAttachment && calc.days > (t.attachmentAfterDays || 0) && !hasAttachment) throw fail(`An attachment is required for ${t.name}${t.attachmentAfterDays ? ` longer than ${t.attachmentAfterDays} day(s)` : ''}`, 'attachment');
  if (t.paid && !rule.allowNegative) {
    const available = L.availableOf(await L.getBalance(ctx.orgId, emp._id, t._id, year));
    if (calc.days > available) throw fail(`Insufficient ${t.name} balance: ${available} day(s) available for ${year}, ${calc.days} requested`, 'days');
  }
  await assertDatesUnlocked(ctx, calc.dates.map((d) => d.date));
  return { rule, year, from, to, half, session, calc };
};

const info = async (ctx, emp, p) => ({
  days: p.calc.days, holidays: p.calc.holidays, weeklyOffs: p.calc.weeklyOffs, dates: p.calc.dates.map((d) => d.date),
  year: p.year, available: p.rule.type.paid ? L.availableOf(await L.getBalance(ctx.orgId, emp._id, p.rule.type._id, p.year)) : null,
});

// The leave types the employee can use, with their balance for a year.
router.get('/leave/types', async (req, res) => {
  const ctx = await A.loadCtx(req.org), emp = await viewable(req, req.query.employeeId), year = yearParam(req.query.year, ctx);
  const rules = await L.loadRules(req.org, emp);
  const bals = new Map((await LeaveBalance.find({ organizationId: req.org, employee: emp._id, year }).lean()).map((b) => [String(b.leaveType), b]));
  res.json([...rules.values()].sort((a, b) => a.type.name.localeCompare(b.type.name)).map((r) => ({
    id: r.type._id, name: r.type.name, code: r.type.code, paid: r.type.paid, allowHalfDay: r.type.allowHalfDay, minDays: r.type.minDays, maxDays: r.type.maxDays,
    requiresAttachment: r.type.requiresAttachment, attachmentAfterDays: r.type.attachmentAfterDays, allowNegative: r.allowNegative, countHolidays: r.countHolidays, countWeeklyOffs: r.countWeeklyOffs,
    available: r.type.paid ? L.availableOf(bals.get(String(r.type._id)) || {}) : null,
  })));
});

// What a request would take, shown while the form is filled in. A problem is reported as `error` rather than failing the call.
router.get('/leave/preview', async (req, res) => {
  const ctx = await A.loadCtx(req.org), emp = await viewable(req, req.query.employeeId), q = req.query;
  try {
    const p = await prepare(ctx, emp, { leaveTypeId: q.leaveTypeId, from: q.from, to: q.to, halfDay: q.halfDay === 'true', halfDaySession: q.halfDaySession }, { hasAttachment: q.attachment === 'true' });
    res.json(await info(ctx, emp, p));
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    // still show what we can (days, holidays, weekly offs, balance) around the problem
    let extra = {};
    try { extra = await info(ctx, emp, await prepare(ctx, emp, { leaveTypeId: q.leaveTypeId, from: q.from, to: q.to, halfDay: q.halfDay === 'true', halfDaySession: q.halfDaySession }, { draft: true })); } catch { /* nothing to show yet */ }
    res.json({ ...extra, error: e.message, field: Object.keys(e.fields || {})[0] });
  }
});

const nextNo = async (org) => {
  const { seq } = await Counter.findOneAndUpdate({ _id: `leave:${org}` }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
  return `LV-${String(seq).padStart(6, '0')}`;
};

// Fields shared by create and edit of a draft
const fields = (p, b, file) => ({
  leaveType: p.rule.type._id, leaveCode: p.rule.type.code, paid: p.rule.type.paid, fromDate: day(p.from), toDate: day(p.to), year: p.year,
  halfDay: p.half, halfDaySession: p.session, days: p.calc.days, dates: p.calc.dates.map((d) => ({ date: day(d.date), weight: d.weight })),
  holidays: p.calc.holidays.map((h) => ({ date: day(h.date), name: h.name })), weeklyOffs: p.calc.weeklyOffs.map(day),
  reason: text(b.reason, 500), allowNegative: p.rule.allowNegative, workflow: p.rule.workflowId,
  ...(file ? { attachment: { key: file.key, name: file.name, mime: file.mime, size: file.size } } : {}),
});
const requireReason = (b) => { if (!text(b.reason, 500)) throw fail('A reason is required', 'reason'); };

// Puts a prepared request into the approval flow (or approves it outright when the leave type needs no approval).
const submit = async (req, ctx, emp, r, p) => {
  const { workflow, levels } = await AP.buildLevels(req.org, emp, 'leave', p.rule.workflowId);
  Object.assign(r, { workflow, levels, status: 'pending', submittedAt: new Date() });
  const x = { employee: emp._id, leaveType: r.leaveType, year: r.year, days: r.days, request: r._id, user: req.user, allowNegative: r.allowNegative, date: day(ctx.today) };
  if (r.paid) { await L.ledger.hold(req.org, { ...x, reason: `${r.requestNo}: ${r.days} day(s) held for approval` }); r.held = true; }
  if (!p.rule.type.requiresApproval) {
    if (r.paid) { await L.ledger.use(req.org, { ...x, reason: `${r.requestNo} approved (no approval required)` }); r.held = false; }
    Object.assign(r, { status: 'approved', decidedAt: new Date() });
    r.levels.forEach((l) => { l.status = 'approved'; l.actedByName = 'Auto-approved'; l.actedAt = new Date(); });
  }
  await r.save();
  await audit(req, 'Leave Applied', { employee: emp, detail: `Request: ${r.requestNo}; Type: ${r.leaveCode}; Dates: ${p.from} to ${p.to}; Days: ${r.days}` });
  await AP.notify(req.org, emp._id, 'Leave submitted', `Your ${p.rule.type.name} request ${r.requestNo} (${p.from} to ${p.to}) was ${r.status === 'approved' ? 'approved' : 'submitted for approval'}.`);
  if (r.status === 'pending') await AP.notifyLevel(req.org, AP.current(r), 'Leave approval pending', `${nameOf(emp)} requested ${r.days} day(s) of ${p.rule.type.name} (${p.from} to ${p.to}) - ${r.requestNo}.`);
};

router.post('/leave/requests', async (req, res) => {
  const b = req.body;
  const emp = b.employeeId && HR.includes(req.role) ? await viewable(req, b.employeeId) : await myEmployee(req);
  const ctx = await A.loadCtx(req.org), file = readAttachment(b.attachment), draft = b.draft === true;
  const created = await A.serial(`leave:${emp._id}`, async () => {
    const p = await prepare(ctx, emp, b, { draft, hasAttachment: !!file });
    if (!draft) requireReason(b);
    else if (!text(b.reason, 500)) b.reason = '(draft)';
    const r = new LeaveRequest({ organizationId: req.org, requestNo: await nextNo(req.org), employee: emp._id, status: 'draft', ...fields(p, b, file && { ...file, key: await storage.put(file.buf) }) });
    if (!draft) await submit(req, ctx, emp, r, p); else await r.save();
    return r;
  });
  res.status(201).json((await views(req, ctx, [created]))[0]);
});

router.put('/leave/requests/:id', async (req, res) => {
  const { r, emp } = await load(req, { owner: true });
  if (r.status !== 'draft') throw new HttpError(409, 'Only a draft can be edited');
  const ctx = await A.loadCtx(req.org), b = req.body, file = readAttachment(b.attachment);
  await A.serial(`leave:${emp._id}`, async () => {
    const p = await prepare(ctx, emp, b, { draft: true, excludeId: r._id });
    if (!text(b.reason, 500)) b.reason = '(draft)';
    Object.assign(r, fields(p, b, file && { ...file, key: await storage.put(file.buf) }));
    await r.save();
  });
  res.json((await views(req, ctx, [r]))[0]);
});

router.post('/leave/requests/:id/submit', async (req, res) => {
  const { r, emp } = await load(req, { owner: true });
  const ctx = await A.loadCtx(req.org);
  await A.serial(`leave:${emp._id}`, async () => {
    if ((await LeaveRequest.findById(r._id).select('status').lean()).status !== 'draft') throw new HttpError(409, 'This request was already submitted');
    const b = { leaveTypeId: String(r.leaveType), from: A.ymdOf(r.fromDate), to: A.ymdOf(r.toDate), halfDay: r.halfDay, halfDaySession: r.halfDaySession, reason: r.reason === '(draft)' ? '' : r.reason };
    const p = await prepare(ctx, emp, b, { excludeId: r._id, hasAttachment: !!r.attachment?.key });
    requireReason(b);
    Object.assign(r, fields(p, b));
    await submit(req, ctx, emp, r, p);
  });
  res.json((await views(req, ctx, [r]))[0]);
});

// ======================================================================
// Views and lists
// ======================================================================
const views = async (req, ctx, items) => {
  const [emps, types] = await Promise.all([
    Employee.find({ _id: { $in: [...items.map((i) => i.employee), ...items.flatMap((i) => i.levels.map((l) => l.approver))].filter(Boolean) } }).select('employeeId firstName lastName').lean(),
    LeaveType.find({ _id: { $in: items.map((i) => i.leaveType) } }).select('name code paid').lean(),
  ]);
  const E = new Map(emps.map((e) => [String(e._id), e])), T = new Map(types.map((t) => [String(t._id), t]));
  return items.map((r) => {
    const e = E.get(String(r.employee)), t = T.get(String(r.leaveType)), cur = AP.current(r), from = A.ymdOf(r.fromDate), mine = String(r.employee) === String(req.user.employeeId);
    const cancellable = !['rejected', 'cancelled'].includes(r.status) && (mine || HR.includes(req.role)) && A.ymdOf(r.toDate) >= ctx.today && (r.status !== 'approved' || from >= ctx.today);
    return {
      id: r._id, requestNo: r.requestNo, employee: e && empView(e), leaveType: { id: r.leaveType, name: t?.name, code: r.leaveCode || t?.code, paid: r.paid },
      from, to: A.ymdOf(r.toDate), days: r.days, halfDay: r.halfDay, halfDaySession: r.halfDaySession, year: r.year, reason: r.reason === '(draft)' ? '' : r.reason, status: r.status,
      holidays: r.holidays.map((h) => ({ date: A.ymdOf(h.date), name: h.name })), weeklyOffs: r.weeklyOffs.map(A.ymdOf),
      attachment: r.attachment?.key ? { name: r.attachment.name, mime: r.attachment.mime, size: r.attachment.size } : null,
      levels: r.levels.map((l) => { const a = E.get(String(l.approver)); return { sequence: l.sequence, approverType: l.approverType, role: l.role, approver: a && nameOf(a), status: l.status, actedBy: l.actedByName, actedAt: l.actedAt, comment: l.comment }; }),
      currentApprover: r.status === 'pending' ? (cur?.approver ? nameOf(E.get(String(cur.approver)) || {}) : cur?.role === 'hr_admin' ? 'HR Admin' : 'Approver') : undefined,
      rejectionReason: r.rejectionReason, cancelReason: r.cancelReason, cancelledBy: r.cancelledByName, cancelledAt: r.cancelledAt,
      canDecide: AP.canDecide(req, r), canCancel: cancellable, canSubmit: r.status === 'draft' && (mine || HR.includes(req.role)),
      submittedAt: r.submittedAt, decidedAt: r.decidedAt, createdAt: r.createdAt,
    };
  });
};
const page = (req, total, items, extra) => { const { limit, page: p } = paging(req.query); return { items, total, page: p, pages: Math.max(Math.ceil(total / limit), 1), ...extra }; };

// Visible: your own; a Manager's team and requests that name them as approver; HR/Admin everything.
const load = async (req, { owner } = {}) => {
  const r = isId(req.params.id) && (await LeaveRequest.findOne({ _id: req.params.id, organizationId: req.org }));
  const emp = r && (await Employee.findById(r.employee));
  const me = String(req.user.employeeId), mine = r && String(r.employee) === me;
  const named = r && r.levels.some((l) => l.approver && String(l.approver) === me);
  const boss = r && req.role === 'manager' && String(emp.reportingManagerId) === me;
  if (!r || !(HR.includes(req.role) || mine || named || boss) || (owner && !(mine || HR.includes(req.role)))) throw new HttpError(404, 'Request not found');
  return { r, emp };
};

router.get('/leave/requests', async (req, res) => {
  const ctx = await A.loadCtx(req.org), me = await myEmployee(req);
  const filter = { organizationId: req.org, employee: me._id };
  if (['draft', 'pending', 'approved', 'rejected', 'cancelled'].includes(req.query.status)) filter.status = req.query.status;
  const { limit, skip } = paging(req.query);
  const [items, total] = await Promise.all([LeaveRequest.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit), LeaveRequest.countDocuments(filter)]);
  res.json(page(req, total, await views(req, ctx, items)));
});

router.get('/leave/approvals', staff, async (req, res) => {
  const ctx = await A.loadCtx(req.org), me = req.user.employeeId;
  const filter = { organizationId: req.org, status: { $ne: 'draft' }, employee: { $ne: me } };
  if (!HR.includes(req.role)) {
    const team = await Employee.find({ organizationId: req.org, reportingManagerId: me }).select('_id').lean();
    filter.$or = [{ employee: { $in: team.map((t) => t._id) } }, { 'levels.approver': me }];
  }
  if (['pending', 'approved', 'rejected', 'cancelled'].includes(req.query.status)) filter.status = req.query.status;
  const { limit, skip } = paging(req.query);
  const [items, total] = await Promise.all([LeaveRequest.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit), LeaveRequest.countDocuments(filter)]);
  res.json(page(req, total, await views(req, ctx, items)));
});

router.get('/leave/requests/:id', async (req, res) => { const { r } = await load(req); res.json((await views(req, await A.loadCtx(req.org), [r]))[0]); });
router.get('/leave/requests/:id/attachment', async (req, res) => {
  const { r } = await load(req);
  if (!r.attachment?.key) throw new HttpError(404, 'No attachment');
  res.set({ 'Content-Type': r.attachment.mime, 'Content-Disposition': `attachment; filename="${r.attachment.name.replace(/"/g, '')}"` }).send(await storage.get(r.attachment.key));
});

// ======================================================================
// Approve / reject / cancel
// ======================================================================
const decide = (verdict) => async (req, res) => {
  const ctx = await A.loadCtx(req.org);
  const out = await A.serial(`leave-req:${req.params.id}`, async () => {
    const { r, emp } = await load(req);
    if (!AP.canDecide(req, r)) throw new HttpError(r.status !== 'pending' ? 409 : 403, r.status !== 'pending' ? `This request is already ${r.status}` : 'You cannot decide this request');
    const now = new Date(), comment = text(req.body.comment, 300) || undefined;
    if (verdict === 'rejected' && !comment) throw bad({ comment: 'Give a reason for rejecting' });
    // HR/Admin decide for every remaining level; others decide only their own
    const targets = HR.includes(req.role) ? r.levels.filter((l) => l.status === 'pending') : [AP.current(r)];
    const x = { employee: emp._id, leaveType: r.leaveType, year: r.year, days: r.days, request: r._id, user: req.user, date: day(ctx.today) };
    const willFinish = verdict === 'rejected' || targets.length >= r.levels.filter((l) => l.status === 'pending').length;
    if (verdict === 'approved' && willFinish) await assertDatesUnlocked(ctx, r.dates.map((d) => A.ymdOf(d.date))); // a locked day cannot be changed, so nothing is approved into it
    if (verdict === 'approved' && willFinish) await PC.lateChangeDates(req, r.dates.map((d) => A.ymdOf(d.date)), 'leave', { employee: emp }); // after the payroll leave cut-off: warn, block, or Super Admin override
    if (willFinish && r.paid && r.held) {
      if (verdict === 'approved') await L.ledger.use(req.org, { ...x, reason: `${r.requestNo} approved: ${r.days} day(s) used` });
      else await L.ledger.release(req.org, { ...x, reason: `${r.requestNo} rejected: ${r.days} day(s) released` });
      r.held = false;
    }
    for (const l of targets) Object.assign(l, { status: verdict, actedBy: req.user._id, actedByName: req.user.name, actedAt: now, comment });
    if (verdict === 'rejected') Object.assign(r, { status: 'rejected', rejectionReason: comment, decidedAt: now });
    else if (!AP.current(r)) Object.assign(r, { status: 'approved', decidedAt: now });
    await r.save();
    const range = `${A.ymdOf(r.fromDate)} to ${A.ymdOf(r.toDate)}`;
    if (r.status !== 'pending') {
      await audit(req, r.status === 'approved' ? 'Leave Approved' : 'Leave Rejected', { employee: emp, detail: `Request: ${r.requestNo}; Type: ${r.leaveCode}; Dates: ${range}; Days: ${r.days}` });
      await AP.notify(req.org, emp._id, `Leave ${r.status}`, `Your ${r.leaveCode} request ${r.requestNo} (${range}) was ${r.status}.${comment && r.status === 'rejected' ? ` Reason: ${comment}` : ''}`);
    } else {
      await audit(req, 'Leave Approved', { employee: emp, detail: `Request: ${r.requestNo}; Level ${targets[0].sequence} of ${r.levels.length}` });
      await AP.notifyLevel(req.org, AP.current(r), 'Leave approval pending', `${nameOf(emp)}'s ${r.leaveCode} request ${r.requestNo} (${range}) awaits your approval.`);
    }
    return r;
  });
  res.json((await views(req, ctx, [out]))[0]);
};
router.post('/leave/requests/:id/approve', decide('approved'));
router.post('/leave/requests/:id/reject', decide('rejected'));

// Cancelling never deletes the request. Pending: the held days are released. Approved (not yet started): the used days go back and the
// attendance for those days recalculates by itself, because attendance reads approved leave. Leave that has started or finished is history and stays.
router.post('/leave/requests/:id/cancel', async (req, res) => {
  const ctx = await A.loadCtx(req.org);
  const out = await A.serial(`leave-req:${req.params.id}`, async () => {
    const { r, emp } = await load(req, { owner: true });
    if (!['draft', 'pending', 'approved'].includes(r.status)) throw new HttpError(409, `This leave is already ${r.status}`);
    const from = A.ymdOf(r.fromDate), to = A.ymdOf(r.toDate), mine = String(r.employee) === String(req.user.employeeId), reason = text(req.body.reason, 300);
    if (to < ctx.today) throw new HttpError(400, 'Leave for a period that is already over cannot be cancelled');
    if (r.status === 'approved' && from < ctx.today) throw new HttpError(400, 'Approved leave that has already started cannot be cancelled. Ask HR to correct the attendance instead');
    if (!mine && !reason) throw bad({ reason: 'Give a reason for cancelling' });
    if (r.status === 'approved') { await assertDatesUnlocked(ctx, r.dates.map((d) => A.ymdOf(d.date))); await PC.lateChangeDates(req, r.dates.map((d) => A.ymdOf(d.date)), 'leave', { employee: emp }); }
    const was = r.status, waiting = AP.current(r), x = { employee: emp._id, leaveType: r.leaveType, year: r.year, days: r.days, request: r._id, user: req.user, date: day(ctx.today) };
    if (r.paid && was === 'approved') await L.ledger.restore(req.org, { ...x, reason: `${r.requestNo} cancelled: ${r.days} day(s) restored` });
    else if (r.paid && r.held) { await L.ledger.release(req.org, { ...x, reason: `${r.requestNo} cancelled: ${r.days} day(s) released` }); r.held = false; }
    Object.assign(r, { status: 'cancelled', cancelledAt: new Date(), cancelledBy: req.user._id, cancelledByName: req.user.name, cancelReason: reason || undefined });
    r.levels.filter((l) => l.status === 'pending').forEach((l) => { l.status = 'rejected'; l.comment = 'Request cancelled'; });
    await r.save();
    await audit(req, 'Leave Cancelled', { employee: emp, detail: `Request: ${r.requestNo}; Was: ${was}; Days: ${r.days}` });
    if (!mine) await AP.notify(req.org, emp._id, 'Leave cancelled', `Your ${r.leaveCode} request ${r.requestNo} (${from} to ${to}) was cancelled by ${req.user.name}.`);
    else await AP.notify(req.org, emp._id, 'Leave cancelled', `You cancelled ${r.leaveCode} request ${r.requestNo} (${from} to ${to}).`);
    // approvers hear about it: whoever it was waiting on, or everyone who approved it
    for (const l of was === 'pending' ? [waiting] : was === 'approved' ? r.levels : []) await AP.notifyLevel(req.org, l, 'Leave cancelled', `${nameOf(emp)} cancelled ${r.leaveCode} request ${r.requestNo} (${from} to ${to}).`);
    return r;
  });
  res.json((await views(req, ctx, [out]))[0]);
});

// ======================================================================
// Calendar
// ======================================================================
router.get('/leave/calendar', async (req, res) => {
  const ctx = await A.loadCtx(req.org), month = String(req.query.month || ctx.today.slice(0, 7));
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw bad({ month: 'Use YYYY-MM' });
  const first = `${month}-01`, last = A.addDays(new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 1)).toISOString().slice(0, 10), -1);
  const own = req.user.employeeId && (await Employee.findOne({ _id: req.user.employeeId, organizationId: req.org }));
  const focus = req.query.employeeId ? await viewable(req, req.query.employeeId) : null;
  const base = focus || own || { holidayCalendarId: undefined };
  const scope = focus ? { _id: focus._id } : { organizationId: req.org, employmentStatus: { $nin: FORMER }, ...teamScope(req) };
  const ids = (await Employee.find({ organizationId: req.org, ...scope }).select('_id').lean()).map((e) => e._id);
  const items = await LeaveRequest.find({ organizationId: req.org, employee: { $in: ids }, status: { $in: ['pending', 'approved'] }, fromDate: { $lte: day(last) }, toDate: { $gte: day(first) } }).sort({ fromDate: 1 });
  const R = base._id ? await require('../shifts').loadResolver(ctx, [base], last) : null;
  const days = [];
  for (let d = first; d <= last; d = A.addDays(d, 1)) {
    const holiday = A.holidayName(ctx, base, d);
    days.push({ date: d, weeklyOff: A.isWeeklyOff(ctx, d, R?.on(base, d).weeklyOff), holiday });
  }
  const views_ = await views(req, ctx, items);
  const orig = new Map(items.map((i) => [String(i._id), i]));
  res.json({ month, firstWeekday: new Date(first).getUTCDay(), weekStartDay: ctx.org.weekStartDay, days, calendarOf: base._id ? nameOf(base) : 'Organization default',
    leaves: views_.map((v) => ({ id: v.id, requestNo: v.requestNo, employee: v.employee, leaveType: v.leaveType, status: v.status, from: v.from, to: v.to, days: v.days, halfDay: v.halfDay, halfDaySession: v.halfDaySession,
      dates: orig.get(String(v.id)).dates.map((x) => A.ymdOf(x.date)).filter((x) => x >= first && x <= last) })) });
});

// ======================================================================
// Balances and the ledger
// ======================================================================
router.get('/leave/balances', async (req, res) => {
  const ctx = await A.loadCtx(req.org), emp = await viewable(req, req.query.employeeId), year = yearParam(req.query.year, ctx);
  if (year === +ctx.today.slice(0, 4)) await L.runAccrual(req.org, { asOf: ctx.today, employeeId: emp._id, quietIfEmpty: true }); // catch up any missed scheduled accrual (idempotent)
  const [rules, bals, types] = await Promise.all([L.loadRules(req.org, emp), LeaveBalance.find({ organizationId: req.org, employee: emp._id, year }).lean(), LeaveType.find({ organizationId: req.org }).lean()]);
  const T = new Map(types.map((t) => [String(t._id), t])), B = new Map(bals.map((b) => [String(b.leaveType), b]));
  const ids = new Set([...[...rules].filter(([, r]) => r.type.paid).map(([id]) => id), ...bals.map((b) => String(b.leaveType))]);
  const items = [...ids].map((id) => {
    const t = T.get(id), b = B.get(id) || {}, r = rules.get(id), n = (k) => L.round(b[k] || 0);
    return { leaveType: { id, name: t.name, code: t.code }, entitlement: r ? r.entitlement : 0, opening: n('opening'), accrued: n('accrued'), adjusted: n('adjusted'), carriedForward: n('carriedForward'), used: n('used'), pending: n('pending'),
      encashed: n('encashed'), expired: n('expired'), carriedOut: n('carriedOut'), available: L.availableOf(b), encashmentAllowed: !!r?.encashmentAllowed, policy: r?.policy };
  }).sort((a, b) => a.leaveType.name.localeCompare(b.leaveType.name));
  res.json({ year, employee: empView(emp), items });
});

router.get('/leave/transactions', async (req, res) => {
  const ctx = await A.loadCtx(req.org), emp = await viewable(req, req.query.employeeId), year = yearParam(req.query.year, ctx);
  const filter = { organizationId: req.org, employee: emp._id, year };
  if (req.query.leaveTypeId) { if (!isId(req.query.leaveTypeId)) throw bad({ leaveTypeId: 'Invalid' }); filter.leaveType = req.query.leaveTypeId; }
  if (req.query.type && TXN_LABEL[req.query.type]) filter.type = req.query.type;
  const { limit, skip } = paging(req.query);
  const [items, total, types] = await Promise.all([LeaveTransaction.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean(), LeaveTransaction.countDocuments(filter), LeaveType.find({ organizationId: req.org }).select('name code').lean()]);
  const T = new Map(types.map((t) => [String(t._id), t]));
  res.json(page(req, total, items.map((t) => ({ id: t._id, date: A.ymdOf(t.date), type: t.type, typeLabel: TXN_LABEL[t.type], leaveType: { id: t.leaveType, name: T.get(String(t.leaveType))?.name, code: T.get(String(t.leaveType))?.code },
    amount: t.amount, balance: t.balanceAfter, reason: t.reason, createdBy: t.createdByName, createdAt: t.createdAt, requestId: t.request }))));
});

// ======================================================================
// HR/Admin: adjustments, opening balances, encashment, accrual, carry forward
// ======================================================================
const manage = can('leaveManage');
const target = async (req, b, { paidOnly = true } = {}) => {
  const errors = {};
  const emp = isId(b.employeeId) && (await Employee.findOne({ _id: b.employeeId, organizationId: req.org }));
  if (!emp) errors.employeeId = 'Choose an employee';
  const type = isId(b.leaveTypeId) && (await LeaveType.findOne({ _id: b.leaveTypeId, organizationId: req.org }));
  if (!type) errors.leaveTypeId = 'Choose a leave type';
  else if (paidOnly && !type.paid) errors.leaveTypeId = `${type.name} is unpaid and has no balance`;
  if (Object.keys(errors).length) throw bad(errors);
  return { emp, type };
};
const amountOf = (v, field, { allowNegative } = {}) => {
  const n = typeof v === 'number' ? v : v === '' || v == null ? NaN : Number(v);
  if (!Number.isFinite(n) || n === 0 || Math.abs(n) > 366 || (!allowNegative && n < 0) || Math.round(n * 100) !== n * 100) throw bad({ [field]: allowNegative ? 'Enter a non-zero number of days (up to 2 decimals)' : 'Enter a number of days above zero (up to 2 decimals)' });
  return n;
};
const dateOrToday = (v, ctx) => (v ? ymdParam(v, 'date') : ctx.today);

router.post('/leave/adjustments', manage, async (req, res) => {
  const b = req.body, ctx = await A.loadCtx(req.org);
  const { emp, type } = await target(req, b);
  const amount = amountOf(b.amount, 'amount', { allowNegative: true }), reason = text(b.reason, 300), date = dateOrToday(b.date, ctx);
  if (!reason) throw bad({ reason: 'A reason is required' });
  const rule = (await L.loadRules(req.org, emp)).get(String(type._id));
  const year = L.yearOf(date);
  const t = await L.post(req.org, { employee: emp._id, leaveType: type._id, year, type: 'adjustment', inc: { adjusted: amount }, amount, reason, date: day(date), user: req.user, guard: amount < 0 && !rule?.allowNegative });
  await audit(req, 'Leave Balance Adjusted', { employee: emp, detail: `Type: ${type.code}; Year: ${year}; Adjustment: ${amount > 0 ? '+' : ''}${amount}` });
  res.status(201).json({ id: t._id, balance: t.balanceAfter ?? L.availableOf(await L.getBalance(req.org, emp._id, type._id, year)), year });
});

router.post('/leave/opening-balances', manage, async (req, res) => {
  const b = req.body, ctx = await A.loadCtx(req.org);
  const { emp, type } = await target(req, b);
  const n = typeof b.days === 'number' ? b.days : Number(b.days), year = yearParam(b.year, ctx);
  if (!Number.isFinite(n) || n < 0 || n > 366 || Math.round(n * 100) !== n * 100) throw bad({ days: 'Enter 0 to 366 days (up to 2 decimals)' });
  const done = await L.post(req.org, { employee: emp._id, leaveType: type._id, year, type: 'opening', inc: { opening: n }, amount: n, reason: text(b.reason, 300) || `Opening balance for ${year}`, date: day(`${year}-01-01`), idem: `opening:${emp._id}:${type._id}:${year}`, user: req.user });
  if (!done) throw new HttpError(409, `An opening balance was already set for ${year}. Use an adjustment to change it`);
  await audit(req, 'Leave Opening Balance Set', { employee: emp, detail: `Type: ${type.code}; Year: ${year}; Days: ${n}` });
  res.status(201).json({ id: done._id, year });
});

router.post('/leave/encashments', manage, async (req, res) => {
  const b = req.body, ctx = await A.loadCtx(req.org);
  const { emp, type } = await target(req, b);
  const days = amountOf(b.days, 'days'), date = dateOrToday(b.date, ctx), year = L.yearOf(date);
  const rule = (await L.loadRules(req.org, emp)).get(String(type._id));
  if (!rule?.encashmentAllowed) throw bad({ leaveTypeId: `${type.name} cannot be encashed for this employee` });
  const t = await L.post(req.org, { employee: emp._id, leaveType: type._id, year, type: 'encashment', inc: { encashed: days }, amount: -days, reason: text(b.reason, 300) || 'Leave encashment', date: day(date), user: req.user, guard: true });
  await audit(req, 'Leave Encashment', { employee: emp, detail: `Type: ${type.code}; Year: ${year}; Days: ${days}` });
  res.status(201).json({ id: t._id, balance: t.balanceAfter, year });
});

router.post('/leave/accrual/run', manage, async (req, res) => {
  const ctx = await A.loadCtx(req.org), b = req.body;
  const asOf = b.asOf ? ymdParam(b.asOf, 'asOf') : ctx.today;
  if (asOf > ctx.today) throw bad({ asOf: 'Accrual cannot be run for a future date' });
  if (asOf < '2000-01-01') throw bad({ asOf: 'Enter a valid date' });
  const opts = { asOf, user: req.user };
  if (b.employeeId && !(isId(b.employeeId) && (await Employee.exists({ _id: b.employeeId, organizationId: req.org })))) throw bad({ employeeId: 'Choose an employee' });
  if (b.leaveTypeId) { if (!(isId(b.leaveTypeId) && (await LeaveType.exists({ _id: b.leaveTypeId, organizationId: req.org })))) throw bad({ leaveTypeId: 'Choose a leave type' }); opts.leaveTypeId = b.leaveTypeId; }
  if (b.employeeId) opts.employeeId = b.employeeId;
  res.json(await L.runAccrual(req.org, opts));
});

router.post('/leave/carry-forward/run', manage, async (req, res) => {
  const ctx = await A.loadCtx(req.org), fromYear = Number(req.body.fromYear), b = req.body;
  if (!Number.isInteger(fromYear) || fromYear < 2000 || fromYear >= +ctx.today.slice(0, 4)) throw bad({ fromYear: 'Choose a leave year that has already ended' });
  if (b.employeeId && !(isId(b.employeeId) && (await Employee.exists({ _id: b.employeeId, organizationId: req.org })))) throw bad({ employeeId: 'Choose an employee' });
  res.json(await L.runCarryForward(req.org, { fromYear, employeeId: b.employeeId || undefined, user: req.user }));
});

// ======================================================================
// Leave policies
// ======================================================================
const policyView = (p, lookups) => ({
  id: p._id, name: p.name, description: p.description, active: p.active, gender: p.gender || 'any', workflowId: p.workflowId,
  employeeTypeIds: p.employeeTypeIds, departmentIds: p.departmentIds, locationIds: p.locationIds,
  applies: { employeeTypes: p.employeeTypeIds.map((i) => lookups.get(String(i))), departments: p.departmentIds.map((i) => lookups.get(String(i))), locations: p.locationIds.map((i) => lookups.get(String(i))) },
  rules: p.rules.map((r) => ({ ...r, leaveType: lookups.get(`t${r.leaveTypeId}`) })),
});
const lookupsFor = async (org, policies) => {
  const mids = policies.flatMap((p) => [...p.employeeTypeIds, ...p.departmentIds, ...p.locationIds]);
  const [ms, ts] = await Promise.all([Master.find({ _id: { $in: mids } }).select('name').lean(), LeaveType.find({ organizationId: org }).select('name code').lean()]);
  return new Map([...ms.map((m) => [String(m._id), m.name]), ...ts.map((t) => [`t${t._id}`, { id: t._id, name: t.name, code: t.code }])]);
};
router.get('/leave/policies', can('leavePolicy'), async (req, res) => {
  const items = await LeavePolicy.find({ organizationId: req.org }).sort({ name: 1 }).lean(), lk = await lookupsFor(req.org, items);
  res.json(items.map((p) => policyView(p, lk)));
});

const optNum = (v, min, max) => { if (v === null || v === undefined || v === '') return undefined; const n = Number(v); return Number.isFinite(n) && n >= min && n <= max ? n : NaN; };
const optBool = (v) => (typeof v === 'boolean' ? v : undefined);
const savePolicy = async (req, existing) => {
  const b = req.body, errors = {}, name = text(b.name, 80);
  if (!name) errors.name = 'Required (max 80 characters)';
  if (!['any', 'male', 'female', 'other'].includes(b.gender || 'any')) errors.gender = 'Choose a gender';
  const ids = async (k, kind) => {
    const v = b[k] ?? [];
    if (!Array.isArray(v) || !v.every(isId)) { errors[k] = 'Invalid selection'; return []; }
    const uniq = [...new Set(v)];
    if (uniq.length && (await Master.countDocuments({ _id: { $in: uniq }, organizationId: req.org, kind })) !== uniq.length) errors[k] = 'Invalid selection';
    return uniq;
  };
  const [employeeTypeIds, departmentIds, locationIds] = [await ids('employeeTypeIds', 'employeeType'), await ids('departmentIds', 'department'), await ids('locationIds', 'location')];
  let workflowId;
  if (b.workflowId) {
    if (isId(b.workflowId) && (await ApprovalWorkflow.exists({ _id: b.workflowId, organizationId: req.org, requestType: 'leave' }))) workflowId = b.workflowId; else errors.workflowId = 'Choose a leave approval workflow';
  }
  const rules = [], seen = new Set();
  if (!Array.isArray(b.rules) || !b.rules.length) errors.rules = 'Add at least one leave type';
  else for (const [i, r] of b.rules.entries()) {
    const bad_ = (m) => { errors.rules = `Rule ${i + 1}: ${m}`; };
    if (!(isId(r?.leaveTypeId) && (await LeaveType.exists({ _id: r.leaveTypeId, organizationId: req.org })))) { bad_('choose a leave type'); continue; }
    if (seen.has(r.leaveTypeId)) { bad_('each leave type can be listed once'); continue; }
    seen.add(r.leaveTypeId);
    const rule = { leaveTypeId: r.leaveTypeId, entitlement: optNum(r.entitlement, 0, 366), maxCarryForward: optNum(r.maxCarryForward, 0, 366), minServiceMonths: optNum(r.minServiceMonths, 0, 120) ?? 0,
      accrualFrequency: r.accrualFrequency || undefined, carryForward: optBool(r.carryForward), encashmentAllowed: optBool(r.encashmentAllowed),
      allowNegative: r.allowNegative === true, countHolidays: r.countHolidays === true, countWeeklyOffs: r.countWeeklyOffs === true, allowedInProbation: r.allowedInProbation !== false };
    if (Number.isNaN(rule.entitlement) || Number.isNaN(rule.maxCarryForward) || Number.isNaN(rule.minServiceMonths)) { bad_('numbers must be between 0 and 366 (service months up to 120)'); continue; }
    if (rule.accrualFrequency && ![...Object.keys(L.FREQ), 'none'].includes(rule.accrualFrequency)) { bad_('choose a valid accrual frequency'); continue; }
    rules.push(rule);
  }
  if (Object.keys(errors).length) throw bad(errors);
  const p = existing || new LeavePolicy({ organizationId: req.org });
  const before = existing && JSON.stringify(existing.toObject());
  const next = { name, description: text(b.description, 300) || undefined, gender: b.gender || 'any', employeeTypeIds, departmentIds, locationIds, workflowId, rules };
  const changed = existing ? Object.keys(next).filter((k) => JSON.stringify(JSON.parse(before)[k] ?? null) !== JSON.stringify(JSON.parse(JSON.stringify(next[k] ?? null)))) : [];
  const wasActive = p.active;
  if (typeof b.active === 'boolean') p.active = b.active;
  Object.assign(p, next);
  try { await p.save(); } catch (e) { if (e.code === 11000) throw bad({ name: 'Already exists' }); throw e; }
  if (!existing) await audit(req, 'Leave Policy Created', { detail: `Policy ID: ${p._id}; Rules: ${rules.length}` });
  else {
    if (changed.length) await audit(req, 'Leave Policy Updated', { detail: `Policy ID: ${p._id}; Fields: ${changed.join(', ')}` });
    if (wasActive !== p.active) await audit(req, `Leave Policy ${p.active ? 'Activated' : 'Deactivated'}`, { detail: `Policy ID: ${p._id}` });
  }
  return policyView(p.toObject(), await lookupsFor(req.org, [p]));
};
router.post('/leave/policies', can('leavePolicy'), async (req, res) => res.status(201).json(await savePolicy(req)));
router.put('/leave/policies/:id', can('leavePolicy'), async (req, res) => {
  const p = isId(req.params.id) && (await LeavePolicy.findOne({ _id: req.params.id, organizationId: req.org }));
  if (!p) throw new HttpError(404, 'Policy not found');
  res.json(await savePolicy(req, p));
});

module.exports = router;
