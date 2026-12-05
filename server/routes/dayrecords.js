// Per-day leave / attendance records. Admins can record a day; only the Super Admin can delete one.
const router = require('express').Router();
const { Employee, LeaveType, AttendanceCode, LeaveRecord, AttendanceRecord } = require('../models');
const { limiters } = require('../ratelimit');
const { HttpError, bad, auth, allow, audit, isId } = require('../lib');
const { isEnabled, assertEnabled } = require('../entitlements');

router.use('/day-records', auth, (req, res, next) => (req.method === 'GET' ? next() : limiters.write(req, res, next)));

const KINDS = {
  leave: { Model: LeaveRecord, Ref: LeaveType, field: 'leaveTypeId', label: 'Leave' },
  attendance: { Model: AttendanceRecord, Ref: AttendanceCode, field: 'codeId', label: 'Attendance' },
};
const day = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(v)) ? new Date(v) : null);
const target = async (req, src) => {
  const date = day(src.date);
  if (!date) throw bad({ date: 'Enter a valid date' });
  const emp = isId(src.employeeId) && (await Employee.findOne({ _id: src.employeeId, organizationId: req.org }));
  if (!emp) throw bad({ employeeId: 'Choose an employee' });
  return { date, emp };
};

router.get('/day-records', allow('super_admin', 'hr_admin'), async (req, res) => {
  const [allowLeave, allowAtt] = await Promise.all([isEnabled(req.org, 'leave'), isEnabled(req.org, 'attendance')]);
  if (!allowLeave && !allowAtt) throw new HttpError(403, 'Attendance and Leave Management are disabled for your organization.', { code: 'MODULE_DISABLED' });
  const { date, emp } = await target(req, req.query);
  const q = { organizationId: req.org, employee: emp._id, date };
  const [leave, attendance] = await Promise.all([allowLeave ? LeaveRecord.findOne(q).lean() : null, allowAtt ? AttendanceRecord.findOne(q).lean() : null]);
  const [lt, ac] = await Promise.all([leave && LeaveType.findById(leave.leaveTypeId).lean(), attendance && AttendanceCode.findById(attendance.codeId).lean()]);
  res.json({ leave: leave ? { id: leave._id, type: lt?.name } : null, attendance: attendance ? { id: attendance._id, code: ac?.code, name: ac?.name } : null });
});

router.post('/day-records/:kind', allow('super_admin', 'hr_admin'), async (req, res) => {
  const k = KINDS[req.params.kind];
  if (!k) throw new HttpError(404, 'Unknown record type');
  await assertEnabled(req.org, req.params.kind, { req, source: 'api', detail: `POST /day-records/${req.params.kind}` });
  const { date, emp } = await target(req, req.body);
  const refId = req.body[k.field];
  if (!(isId(refId) && (await k.Ref.exists({ _id: refId, organizationId: req.org, active: true })))) throw bad({ [k.field]: 'Choose an active option' });
  try { await k.Model.create({ organizationId: req.org, employee: emp._id, date, [k.field]: refId }); } catch (e) {
    if (e.code === 11000) throw new HttpError(409, `A ${k.label.toLowerCase()} record already exists for that day`);
    throw e;
  }
  await audit(req, `${k.label} Recorded`, { employee: emp, detail: `Date: ${req.body.date}` });
  res.status(201).json({ ok: true });
});

router.delete('/day-records/:kind', allow('super_admin'), async (req, res) => {
  const k = KINDS[req.params.kind];
  if (!k) throw new HttpError(404, 'Unknown record type');
  await assertEnabled(req.org, req.params.kind, { req, source: 'api', detail: `DELETE /day-records/${req.params.kind}` });
  const { date, emp } = await target(req, req.query);
  const rec = await k.Model.findOneAndDelete({ organizationId: req.org, employee: emp._id, date });
  if (!rec) throw new HttpError(404, `No ${k.label.toLowerCase()} record for that employee on that day`);
  await audit(req, `${k.label} Deleted`, { employee: emp, detail: `Date: ${req.query.date}` });
  res.json({ ok: true });
});

module.exports = router;
