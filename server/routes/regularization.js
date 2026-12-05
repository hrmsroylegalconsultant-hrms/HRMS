// Attendance regularization: employees request a correction; it runs through the attendance_regularization approval
// workflow; on final approval the attendance is updated while every original punch is kept.
const express = require('express');
const router = express.Router();
const { Employee, Attendance, AttendancePunch, Regularization, ATT_STATUSES, REG_TYPES, FORMER } = require('../models');
const { limiters } = require('../ratelimit');
const { HttpError, bad, auth, audit, isId, paging } = require('../lib');
const { requireModule } = require('../entitlements');
const storage = require('../storage');
const A = require('../attendance');
const PC = require('../payrollConfig'); // Phase 9: payroll cut-offs apply to late attendance, leave and salary changes

router.use('/regularizations', auth, requireModule('attendance'), (req, res, next) => (req.method === 'GET' ? next() : limiters.write(req, res, next)), express.json({ limit: '8mb' }));

const AP = require('../approval');
const { HR } = AP;
const TYPE_LABEL = { missing_checkin: 'Missing Check-in', missing_checkout: 'Missing Check-out', wrong_punch: 'Wrong Punch', wrong_status: 'Wrong Attendance Status' };

const buildLevels = (org, emp) => AP.buildLevels(org, emp, 'attendance_regularization');
const { current, canDecide, notify } = AP;

const view = async (req, r, emp, names) => {
  const ymd = A.ymdOf(r.date);
  const decide = canDecide(req, r);
  return {
    id: r._id, date: ymd, type: r.type, typeLabel: TYPE_LABEL[r.type], status: r.status,
    employee: { id: emp._id, code: emp.employeeId, name: `${emp.firstName} ${emp.lastName}` },
    requestedCheckIn: r.requestedCheckIn, requestedCheckOut: r.requestedCheckOut, requestedStatus: r.requestedStatus,
    reason: r.reason, remarks: r.remarks, attachment: r.attachment?.key ? { name: r.attachment.name, mime: r.attachment.mime, size: r.attachment.size } : null,
    levels: r.levels.map((l) => ({ sequence: l.sequence, approverType: l.approverType, role: l.role, approver: names.get(String(l.approver)), status: l.status, actedBy: l.actedByName, actedAt: l.actedAt, comment: l.comment })),
    awaiting: r.status === 'pending' ? (names.get(String(current(r)?.approver)) || (current(r)?.role === 'hr_admin' ? 'HR Admin' : 'Approver')) : undefined,
    canDecide: decide, createdAt: r.createdAt, updatedAt: r.updatedAt,
  };
};
const nameMap = async (org, regs) => new Map((await Employee.find({ organizationId: org, _id: { $in: regs.flatMap((r) => r.levels.map((l) => l.approver)).filter(Boolean) } }).select('firstName lastName').lean()).map((e) => [String(e._id), `${e.firstName} ${e.lastName}`]));

// Who may see which requests: own always; a Manager their reports' and any they are named on; HR/Admin everything.
const listFilter = async (req) => {
  const me = req.user.employeeId, scope = req.query.scope;
  if (scope === 'mine' || req.role === 'employee' || !(HR.includes(req.role) || req.role === 'manager')) return { employee: me };
  if (HR.includes(req.role)) return {};
  if (scope === 'pending') return { 'levels.approver': me };
  const team = await Employee.find({ organizationId: req.org, reportingManagerId: me }).select('_id').lean();
  return { $or: [{ employee: { $in: team.map((t) => t._id) } }, { 'levels.approver': me }] };
};

router.get('/regularizations', async (req, res) => {
  const filter = { organizationId: req.org, ...(await listFilter(req)) };
  if (['pending', 'approved', 'rejected'].includes(req.query.status)) filter.status = req.query.status;
  const { limit, page, skip } = paging(req.query);
  const [items, total] = await Promise.all([Regularization.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(), Regularization.countDocuments(filter)]);
  const emps = new Map((await Employee.find({ _id: { $in: items.map((i) => i.employee) } }).select('employeeId firstName lastName').lean()).map((e) => [String(e._id), e]));
  const names = await nameMap(req.org, items);
  res.json({ items: await Promise.all(items.map((r) => view(req, r, emps.get(String(r.employee)), names))), total, page, pages: Math.max(Math.ceil(total / limit), 1) });
});

const load = async (req) => {
  const r = isId(req.params.id) && (await Regularization.findOne({ _id: req.params.id, organizationId: req.org }));
  const emp = r && (await Employee.findById(r.employee));
  const mine = r && String(r.employee) === String(req.user.employeeId);
  const named = r && r.levels.some((l) => l.approver && String(l.approver) === String(req.user.employeeId));
  const boss = r && req.role === 'manager' && String(emp.reportingManagerId) === String(req.user.employeeId);
  if (!r || !(HR.includes(req.role) || mine || named || boss)) throw new HttpError(404, 'Request not found');
  return { r, emp };
};
router.get('/regularizations/:id', async (req, res) => { const { r, emp } = await load(req); res.json(await view(req, r, emp, await nameMap(req.org, [r]))); });
router.get('/regularizations/:id/attachment', async (req, res) => {
  const { r } = await load(req);
  if (!r.attachment?.key) throw new HttpError(404, 'No attachment');
  res.set({ 'Content-Type': r.attachment.mime, 'Content-Disposition': `attachment; filename="${r.attachment.name.replace(/"/g, '')}"` }).send(await storage.get(r.attachment.key));
});

router.post('/regularizations', async (req, res) => {
  const ctx = await A.loadCtx(req.org), b = req.body, errors = {};
  if (!req.user.employeeId) throw new HttpError(403, 'No employee profile is linked to your account');
  const emp = await Employee.findOne({ _id: req.user.employeeId, organizationId: req.org });
  if (!emp || FORMER.includes(emp.employmentStatus)) throw new HttpError(403, 'You cannot raise requests');
  if (!REG_TYPES.includes(b.type)) errors.type = 'Choose what needs correcting';
  if (!A.isYmd(b.date) || b.date > ctx.today) errors.date = 'Choose a date that is not in the future';
  else if (A.ymdOf(emp.dateOfJoining) > b.date) errors.date = 'Before you joined';
  for (const k of ['checkIn', 'checkOut']) if (b[k] && !A.isHm(b[k])) errors[k] = 'Use HH:MM (24-hour)';
  if (b.type === 'missing_checkin' && !b.checkIn) errors.checkIn = 'Enter the check-in time';
  if (b.type === 'missing_checkout' && !b.checkOut) errors.checkOut = 'Enter the check-out time';
  if (b.type === 'wrong_punch' && !b.checkIn && !b.checkOut) errors.checkIn = 'Enter the correct check-in and/or check-out time';
  if (b.type === 'wrong_status' && !ATT_STATUSES.includes(b.requestedStatus)) errors.requestedStatus = 'Choose the correct status';
  const reason = String(b.reason || '').trim().slice(0, 500);
  if (!reason) errors.reason = 'A reason is required';
  let file;
  if (b.attachment) {
    const buf = typeof b.attachment.data === 'string' ? Buffer.from(b.attachment.data, 'base64') : null;
    const kind = buf?.length && storage.sniff(buf);
    if (!buf?.length) errors.attachment = 'The file is empty';
    else if (buf.length > storage.MAX_BYTES) errors.attachment = 'File must be 5 MB or smaller';
    else if (!kind) errors.attachment = 'Only PDF, PNG, JPG or WebP files are allowed';
    else file = { buf, name: `${String(b.attachment.name || 'attachment').replace(/\.[^.]*$/, '').replace(/[^\w -]/g, '_').trim().slice(0, 80) || 'attachment'}.${kind[1]}`, mime: kind[0], size: buf.length };
  }
  if (Object.keys(errors).length) throw bad(errors);
  const only = b.type === 'wrong_status' ? {} : { in: b.type !== 'missing_checkout' ? b.checkIn : undefined, out: b.type !== 'missing_checkin' ? b.checkOut : undefined };
  await A.assertUnlocked(ctx, b.date);
  const { checkIn, checkOut } = A.requestedTimes(ctx, b.date, only.in, only.out, await A.shiftOn(ctx, emp, b.date));
  // the corrected pair must still make sense against whatever punch is being kept
  const have = await Attendance.findOne({ organizationId: req.org, employee: emp._id, date: A.dayDate(b.date) }).select('_id');
  const kept = async (type, sort) => have && (await AttendancePunch.findOne({ attendance: have._id, type, active: true }).sort({ at: sort }))?.at;
  const [fin, fout] = [checkIn || (await kept('in', 1)), checkOut || (await kept('out', -1))];
  if (b.type !== 'wrong_status' && fin && fout && fout <= fin) throw bad({ checkOut: 'Check-out must be after check-in' });
  if (await Regularization.exists({ organizationId: req.org, employee: emp._id, date: A.dayDate(b.date), status: 'pending' })) throw new HttpError(409, 'A request for that date is already pending');

  const { workflow, levels } = await buildLevels(req.org, emp);
  const r = await Regularization.create({
    organizationId: req.org, employee: emp._id, date: A.dayDate(b.date), type: b.type, requestedCheckIn: checkIn, requestedCheckOut: checkOut,
    requestedStatus: b.type === 'wrong_status' ? b.requestedStatus : undefined, reason, remarks: String(b.remarks || '').trim().slice(0, 500) || undefined,
    attachment: file && { key: await storage.put(file.buf), name: file.name, mime: file.mime, size: file.size }, workflow, levels,
  });
  await audit(req, 'Regularization Requested', { employee: emp, detail: `Date: ${b.date}; Type: ${b.type}` });
  await notify(req.org, current(r).approver, 'Regularization request', `${emp.firstName} ${emp.lastName} requested an attendance correction for ${b.date}.`);
  res.status(201).json(await view(req, r, emp, await nameMap(req.org, [r])));
});

// Final approval: update the attendance row. Original punches are superseded (kept), not overwritten.
const apply = async (req, ctx, r, emp) => {
  const ymd = A.ymdOf(r.date);
  const [prev] = await A.daysFor(ctx, [emp], ymd, ymd);
  const [att, created] = await A.rowFor(ctx, emp, ymd, 'manual');
  if (created) await audit(req, 'Attendance Created', { employee: emp, detail: `Date: ${ymd}` });
  const before = A.snapshot(ctx, att, prev?.status);
  await A.applyTimes(ctx, att, { checkIn: r.requestedCheckIn, checkOut: r.requestedCheckOut }, { userId: req.user._id, reason: r.reason, regularization: r._id });
  if (r.type === 'wrong_status') att.statusOverride = r.requestedStatus;
  await A.refresh(ctx, att);
  const [now] = await A.daysFor(ctx, [emp], ymd, ymd);
  await A.logChange(ctx, emp, ymd, 'regularization', before, A.snapshot(ctx, att, now.status), { user: req.user, reason: r.reason });
  await audit(req, 'Attendance Updated', { employee: emp, detail: `Date: ${ymd}; By regularization` });
};

const decide = (verdict) => async (req, res) => {
  const { r, emp } = await load(req);
  if (!canDecide(req, r)) throw new HttpError(r.status !== 'pending' ? 409 : 403, r.status !== 'pending' ? `This request is already ${r.status}` : 'You cannot decide this request');
  const now = new Date(), comment = String(req.body.comment || '').trim().slice(0, 300) || undefined;
  if (verdict === 'approved') await A.assertUnlocked(await A.loadCtx(req.org), A.ymdOf(r.date)); // a locked day cannot be changed, so nothing is approved into it
  if (verdict === 'approved') await PC.lateChangeOn(req, A.ymdOf(r.date), 'attendance', { employee: emp }); // after the payroll attendance cut-off: warn, block, or Super Admin override
  if (verdict === 'rejected' && !comment) throw bad({ comment: 'Give a reason for rejecting' });
  // HR/Admin decide for every remaining level; others decide only their own
  const targets = HR.includes(req.role) ? r.levels.filter((l) => l.status === 'pending') : [current(r)];
  for (const l of targets) Object.assign(l, { status: verdict, actedBy: req.user._id, actedByName: req.user.name, actedAt: now, comment });
  const next = current(r);
  if (verdict === 'rejected') r.status = 'rejected'; else if (!next) r.status = 'approved';
  await r.save();
  const ymd = A.ymdOf(r.date);
  if (r.status === 'approved') await apply(req, await A.loadCtx(req.org), r, emp);
  if (r.status !== 'pending') {
    await audit(req, r.status === 'approved' ? 'Regularization Approved' : 'Regularization Rejected', { employee: emp, detail: `Date: ${ymd}` });
    await notify(req.org, emp._id, `Regularization ${r.status}`, `Your attendance correction for ${ymd} was ${r.status}.`);
  } else {
    await audit(req, 'Regularization Approved', { employee: emp, detail: `Date: ${ymd}; Level ${targets[0].sequence} of ${r.levels.length}` });
    await notify(req.org, next.approver, 'Regularization request', `${emp.firstName} ${emp.lastName}'s correction for ${ymd} awaits your approval.`);
  }
  res.json(await view(req, r, emp, await nameMap(req.org, [r])));
};
router.post('/regularizations/:id/approve', decide('approved'));
router.post('/regularizations/:id/reject', decide('rejected'));

module.exports = router;
