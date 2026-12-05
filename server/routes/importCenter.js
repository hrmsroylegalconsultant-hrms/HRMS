// Import Center: one engine for every bulk import. Each type below describes its columns, how a row is checked (nothing is written) and
// how a checked row is applied. Applying goes through the same code the screens use (saveMaster, manualChange, leave ledger, assignSalary,
// shift place, ...), so an imported row obeys the same rules, locks, cut-offs and audit trail as one entered by hand.
//   GET  /                 the types this person may use, plus recent runs
//   GET  /:type/template   a CSV with the columns and one example row
//   POST /:type/validate   { file } -> every row checked: ok / error / duplicate
//   POST /:type            { file, skipInvalid } -> re-checks, then applies the ok rows
const express = require('express');
const router = express.Router();
const { Employee, Master, Attendance, AttendancePunch, AttendanceChange, LeaveType, LeaveTransaction, Shift, ShiftRotation, ShiftChange, CtcComponent, User, Separation, Notification, ATT_STATUSES, FORMER } = require('../models');
const { ImportLog } = require('../configModels');
const { limiters } = require('../ratelimit');
const { HttpError, auth, can, audit, onLeaving, PERMISSIONS } = require('../lib');
const { getEntitlements, assertEnabled } = require('../entitlements');
const A = require('../attendance');
const L = require('../leave');
const SH = require('../shifts');
const PC = require('../payrollConfig');
const sheet = require('./bulk').sheet;
const config = require('./config');
const comp = require('./compensation');
const attendance = require('./attendance');
const shifts = require('./shifts');

router.use(auth, can('importCenter'), (req, res, next) => (req.method === 'GET' ? next() : limiters.write(req, res, next)), express.json({ limit: '8mb' }));

// ---------- helpers ----------
const sub = (req, extra) => Object.assign(Object.create(req), extra); // the same request, with another body / params (for the shared save functions)
const slug = (s) => String(s).trim().toLowerCase().replace(/[\s-]+/g, '_');
const iso = (v) => { const d = sheet.toDate(v); return d ? d.toISOString().slice(0, 10) : d; }; // '' -> null, bad -> undefined
const hm = (v) => {
  if (v instanceof Date) return `${String(v.getUTCHours()).padStart(2, '0')}:${String(v.getUTCMinutes()).padStart(2, '0')}`;
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(String(v).trim());
  return m && +m[1] < 24 && +m[2] < 60 ? `${m[1].padStart(2, '0')}:${m[2]}` : undefined;
};
const yes = (v) => /^(y|yes|true|1)$/i.test(String(v).trim());
const nameOf = (e) => `${e.firstName} ${e.lastName}`;
const msgOf = (e) => (e?.fields ? Object.values(e.fields).join('; ') : e?.code === 11000 ? 'Already exists' : e?.status ? e.message : 'Could not be saved');
const col = (key, label, sample, o = {}) => ({ key, label, sample, aliases: [], required: false, ...o });
const days = (a, b) => { const out = []; for (let d = a; d <= b; d = A.addDays(d, 1)) out.push(d); return out; };

// Per-request lookups, loaded once when first needed.
const makeCtx = async (req) => {
  const c = { req, actx: await A.loadCtx(req.org), seen: new Set(), cache: new Map() };
  const once = (k, f) => { if (!c.cache.has(k)) c.cache.set(k, f()); return c.cache.get(k); };
  c.people = () => once('people', async () => {
    const list = await Employee.find({ organizationId: req.org }).select('employeeId firstName lastName dateOfJoining employmentStatus officialEmail').lean();
    return new Map(list.map((e) => [e.employeeId.toLowerCase(), e]));
  });
  c.person = async (code) => (await c.people()).get(String(code).trim().toLowerCase());
  c.masters = (kind) => once(`m:${kind}`, async () => new Map((await Master.find({ organizationId: req.org, kind }).select('name code active').lean()).map((m) => [m.name.toLowerCase(), m])));
  c.codes = (kind) => once(`c:${kind}`, async () => new Set((await Master.find({ organizationId: req.org, kind, code: { $type: 'string' } }).select('code').lean()).map((m) => m.code)));
  c.leaveTypes = () => once('lt', async () => LeaveType.find({ organizationId: req.org }).select('name code paid active').lean());
  c.shifts = () => once('sh', async () => Shift.find({ organizationId: req.org }).lean());
  c.rotations = () => once('rot', async () => ShiftRotation.find({ organizationId: req.org }).lean());
  c.components = () => once('comp', async () => CtcComponent.find({ organizationId: req.org }).select('code name calculationType status').lean());
  c.lock = (ymd) => once(`lock:${ymd}`, async () => A.lockOf(c.actx, ymd));
  return c;
};

// ---------- org structure (departments, sub-departments, business units, locations) ----------
const autoCode = async (ctx, kind, name) => {
  const used = await ctx.codes(kind), base = name.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8) || 'X';
  let code = base, n = 1;
  while (used.has(code) || ctx.seen.has(`code|${kind}|${code}`)) code = `${base.slice(0, 8 - String(n).length)}${n++}`;
  return code;
};
const orgType = (kind, label, perm, extra, rowExtra) => ({
  label, group: 'Organization', perm, hint: `Name is required. A code is generated when left blank. Existing ${label.toLowerCase()}s with the same name are skipped.`,
  cols: () => [col('name', 'Name', 'Litigation', { required: true, aliases: [label.toLowerCase().replace(/\W/g, '')] }), col('code', 'Code', 'LIT'), ...extra],
  async row(v, x) {
    const name = v.name.trim();
    if (!name) x.err('name', 'Required'); else if (name.length > 80) x.err('name', 'At most 80 characters');
    else {
      if ((await x.ctx.masters(kind)).has(name.toLowerCase())) x.dupe(`"${name}" already exists`);
      else if (x.ctx.seen.has(`name|${kind}|${name.toLowerCase()}`)) x.dupe(`"${name}" appears twice in this file`);
      x.ctx.seen.add(`name|${kind}|${name.toLowerCase()}`);
    }
    let code = v.code.trim().toUpperCase();
    if (code) {
      if (!/^[A-Z0-9_-]{1,12}$/.test(code)) x.err('code', '1-12 letters, digits, - or _');
      else if ((await x.ctx.codes(kind)).has(code) || x.ctx.seen.has(`code|${kind}|${code}`)) x.err('code', `"${code}" is already used`);
    } else if (name) code = await autoCode(x.ctx, kind, name);
    x.ctx.seen.add(`code|${kind}|${code}`);
    return { name, code, ...(await rowExtra(v, x)) };
  },
  apply: (d, ctx) => config.saveMaster(sub(ctx.req, { spec: config.KIND[kind], params: { kind }, body: d })),
});
const headOf = async (v, x) => {
  if (!v.head) return {};
  const p = await x.ctx.person(v.head);
  if (!p) x.err('head', `"${v.head}" is not an employee`); else if (FORMER.includes(p.employmentStatus)) x.err('head', `${p.employeeId} has left`); else return { headId: String(p._id) };
  return {};
};

// ---------- the types ----------
const TYPES = {
  employees: {
    label: 'Employees', group: 'People', perm: 'importCenter', href: '#/employees/import',
    hint: 'Create employees from a spreadsheet. Opens the employee importer, which checks every row first.',
  },
  departments: orgType('department', 'Department', 'departments', [col('description', 'Description', 'Court and tribunal matters'), col('head', 'Head', 'RLC0001', { aliases: ['departmenthead', 'heademployeeid'] })],
    async (v, x) => ({ description: v.description.trim(), ...(await headOf(v, x)) })),
  subDepartments: orgType('subDepartment', 'Sub-department', 'departments', [col('department', 'Department', 'Legal', { required: true }), col('description', 'Description', 'Civil litigation')],
    async (v, x) => {
      const dep = v.department && (await x.ctx.masters('department')).get(v.department.trim().toLowerCase());
      if (!v.department) x.err('department', 'Required'); else if (!dep) x.err('department', `"${v.department}" is not a department`); else if (!dep.active) x.err('department', `"${v.department}" is inactive`);
      return { description: v.description.trim(), parentId: dep ? String(dep._id) : undefined };
    }),
  businessUnits: orgType('businessUnit', 'Business Unit', 'businessUnits', [col('description', 'Description', 'West region'), col('head', 'Head', 'RLC0001', { aliases: ['unithead', 'heademployeeid'] })],
    async (v, x) => ({ description: v.description.trim(), ...(await headOf(v, x)) })),
  locations: orgType('location', 'Location', 'locations', [col('address', 'Address', '12 Fort Road'), col('city', 'City', 'Mumbai'), col('state', 'State', 'Maharashtra'), col('country', 'Country', 'India'), col('pincode', 'Pincode', '400001')],
    async (v, x) => {
      const pincode = v.pincode.trim(), country = v.country.trim() || 'India';
      if (pincode && country === 'India' && !/^\d{6}$/.test(pincode)) x.err('pincode', 'Indian pincodes have 6 digits');
      return { address: v.address.trim(), city: v.city.trim(), state: v.state.trim(), country, pincode };
    }),

  attendance: {
    label: 'Attendance', group: 'Attendance', perm: 'attendanceManage', maxRows: 2000,
    hint: 'Sets a day\'s punches and/or status per employee, exactly like a manual change. Locked days and payroll cut-offs are respected. Status: present, absent, half_day, weekly_off, holiday, leave, wfh, on_duty, missed_punch or auto.',
    cols: () => [col('employee', 'Employee ID', 'RLC0004', { required: true, aliases: ['employeecode', 'empid'] }), col('date', 'Date', '2026-10-15', { required: true }), col('checkIn', 'Check In', '09:30', { aliases: ['in', 'intime'] }), col('checkOut', 'Check Out', '18:30', { aliases: ['out', 'outtime'] }),
      col('status', 'Status', 'present'), col('remarks', 'Remarks', ''), col('reason', 'Reason', 'Back-filled from the old system')],
    async row(v, x) {
      const e = await x.ctx.person(v.employee), date = iso(v.date), d = {};
      if (!e) x.err('employee', `"${v.employee}" not found`);
      if (date === undefined || date === null) x.err('date', 'Use YYYY-MM-DD or DD/MM/YYYY');
      else if (date > x.ctx.actx.today) x.err('date', 'Cannot be in the future');
      else if (e && A.ymdOf(e.dateOfJoining) > date) x.err('date', 'Before the employee joined');
      else if (await x.ctx.lock(date)) x.err('date', `${date} is locked`);
      if (v.checkIn && !hm(v.checkIn)) x.err('checkIn', 'Use HH:MM (24-hour)');
      if (v.checkOut && !hm(v.checkOut)) x.err('checkOut', 'Use HH:MM (24-hour)');
      const ALIAS = { p: 'present', a: 'absent', hd: 'half_day', wo: 'weekly_off', h: 'holiday', l: 'leave', od: 'on_duty', mp: 'missed_punch' };
      if (v.status) { const s = ALIAS[slug(v.status)] || slug(v.status); if (s === 'auto' || ATT_STATUSES.includes(s)) d.status = s; else x.err('status', `Use one of: ${ATT_STATUSES.join(', ')}, auto`); }
      if (!v.status && !v.checkIn && !v.checkOut) x.err('status', 'Give a status or a punch time');
      if (e && date && x.ctx.seen.has(`att|${e._id}|${date}`)) x.dupe(`${e.employeeId} ${date} appears twice in this file`);
      if (e && date) x.ctx.seen.add(`att|${e._id}|${date}`);
      return { ...d, employeeId: e && String(e._id), date, checkIn: hm(v.checkIn), checkOut: hm(v.checkOut), remarks: v.remarks.trim() || undefined, reason: v.reason.trim() || 'Bulk attendance import' };
    },
    apply: (d, ctx) => attendance.manualChange(ctx.req, d),
  },

  attendanceDelete: {
    label: 'Attendance deletion', group: 'Attendance', perm: 'dayRecordDelete', maxRows: 1000, destructive: true,
    hint: 'Removes the attendance rows and punches for each employee between From Date and To Date (To Date defaults to From Date; at most 62 days a row). The day then reads as if nothing was recorded. Locked days and payroll cut-offs are respected. Super Admin only.',
    cols: () => [col('employee', 'Employee ID', 'RLC0004', { required: true, aliases: ['employeecode', 'empid'] }), col('from', 'From Date', '2026-10-01', { required: true, aliases: ['date', 'fromdate'] }), col('to', 'To Date', '2026-10-05', { aliases: ['todate'] }), col('reason', 'Reason', 'Uploaded against the wrong employee', { required: true })],
    async row(v, x) {
      const e = await x.ctx.person(v.employee), from = iso(v.from), to = v.to ? iso(v.to) : from;
      if (!e) x.err('employee', `"${v.employee}" not found`);
      if (!from) x.err('from', 'Use YYYY-MM-DD or DD/MM/YYYY');
      if (to === undefined) x.err('to', 'Use YYYY-MM-DD or DD/MM/YYYY');
      if (!v.reason.trim()) x.err('reason', 'Required');
      if (from && to) {
        if (to < from) x.err('to', 'Before From Date');
        else if (days(from, to).length > 62) x.err('to', 'At most 62 days a row');
        else if (to > x.ctx.actx.today) x.err('to', 'Cannot be in the future');
        else for (const d of days(from, to)) if (await x.ctx.lock(d)) { x.err('from', `${d} is locked`); break; }
        if (e && x.ctx.seen.has(`del|${e._id}|${from}`)) x.dupe('Same employee and From Date appear twice in this file');
        if (e) x.ctx.seen.add(`del|${e._id}|${from}`);
      }
      return { employeeId: e && String(e._id), from, to, reason: v.reason.trim().slice(0, 300) };
    },
    async apply(d, ctx) {
      const { req, actx } = ctx, emp = await Employee.findOne({ _id: d.employeeId, organizationId: req.org });
      const range = { $gte: A.dayDate(d.from), $lte: A.dayDate(d.to) };
      for (const day of days(d.from, d.to)) await PC.lateChangeOn(req, day, 'attendance', { employee: emp }); // payroll cut-off: warn, block, or Super Admin override
      const rows = await Attendance.find({ organizationId: req.org, employee: emp._id, date: range }).select('_id date status checkIn checkOut').lean();
      if (!rows.length) throw new HttpError(404, 'No attendance recorded in that range');
      await AttendancePunch.deleteMany({ organizationId: req.org, attendance: { $in: rows.map((r) => r._id) } });
      await Attendance.deleteMany({ _id: { $in: rows.map((r) => r._id) } });
      for (const r of rows) await AttendanceChange.create({ organizationId: req.org, employee: emp._id, date: r.date, kind: 'deleted', changes: [{ field: 'attendance', from: r.status, to: 'deleted' }], reason: d.reason, by: req.user._id, byName: req.user.name });
      await audit(req, 'Attendance Deleted', { employee: emp, detail: `${d.from} to ${d.to}; Days: ${rows.length}; Source: bulk import` });
    },
  },

  leaves: {
    label: 'Leave balances', group: 'Leave', perm: 'leaveManage',
    hint: 'Opening balances (once per employee, leave type and year) or signed adjustments, posted to the leave ledger. Type: opening or adjustment (default opening). Only paid leave types carry a balance.',
    cols: () => [col('employee', 'Employee ID', 'RLC0004', { required: true, aliases: ['employeecode', 'empid'] }), col('leaveType', 'Leave Type', 'CL', { required: true, aliases: ['leave', 'leavecode'] }), col('year', 'Year', '2026'), col('days', 'Days', '12', { required: true, aliases: ['balance', 'amount'] }),
      col('kind', 'Type', 'opening', { aliases: ['entrytype'] }), col('reason', 'Reason', 'Migrated balance')],
    async row(v, x) {
      const e = await x.ctx.person(v.employee), key = v.leaveType.trim().toLowerCase();
      const t = key && (await x.ctx.leaveTypes()).find((l) => l.code.toLowerCase() === key || l.name.toLowerCase() === key);
      const year = v.year ? Number(v.year) : +x.ctx.actx.today.slice(0, 4), kind = v.kind ? slug(v.kind) : 'opening', n = Number(v.days);
      if (!e) x.err('employee', `"${v.employee}" not found`); else if (FORMER.includes(e.employmentStatus)) x.err('employee', `${e.employeeId} has left`);
      if (!v.leaveType) x.err('leaveType', 'Required'); else if (!t) x.err('leaveType', `"${v.leaveType}" is not a leave type`); else if (!t.paid) x.err('leaveType', `${t.name} is unpaid and has no balance`);
      if (!Number.isInteger(year) || year < 2000 || year > 2100) x.err('year', 'Enter a year such as 2026');
      if (!['opening', 'adjustment'].includes(kind)) x.err('kind', 'Use opening or adjustment');
      if (v.days === '' || !Number.isFinite(n) || Math.round(n * 100) !== n * 100 || Math.abs(n) > 366) x.err('days', 'Enter a number of days (up to 2 decimals)');
      else if (kind === 'opening' && n < 0) x.err('days', 'An opening balance cannot be negative');
      else if (kind === 'adjustment' && n === 0) x.err('days', 'An adjustment cannot be zero');
      if (e && t && kind === 'opening' && Number.isInteger(year)) {
        if (x.ctx.seen.has(`lv|${e._id}|${t._id}|${year}`)) x.dupe('Opening balance for this employee, leave type and year appears twice in this file');
        else if (await LeaveTransaction.exists({ organizationId: x.ctx.req.org, idem: `opening:${e._id}:${t._id}:${year}` })) x.dupe(`An opening balance was already set for ${year}. Use type "adjustment" to change it`);
        x.ctx.seen.add(`lv|${e._id}|${t._id}|${year}`);
      }
      return { employeeId: e && String(e._id), leaveTypeId: t && String(t._id), year, kind, days: n, reason: v.reason.trim().slice(0, 300) };
    },
    async apply(d, ctx) {
      const { req, actx } = ctx, emp = await Employee.findOne({ _id: d.employeeId, organizationId: req.org });
      if (d.kind === 'opening') {
        const done = await L.post(req.org, { employee: emp._id, leaveType: d.leaveTypeId, year: d.year, type: 'opening', inc: { opening: d.days }, amount: d.days, reason: d.reason || `Opening balance for ${d.year}`, date: new Date(`${d.year}-01-01`), idem: `opening:${emp._id}:${d.leaveTypeId}:${d.year}`, user: req.user });
        if (!done) throw new HttpError(409, `An opening balance was already set for ${d.year}`);
        await audit(req, 'Leave Opening Balance Set', { employee: emp, detail: `Year: ${d.year}; Days: ${d.days}; Source: bulk import` });
      } else {
        const rule = (await L.loadRules(req.org, emp)).get(String(d.leaveTypeId));
        await L.post(req.org, { employee: emp._id, leaveType: d.leaveTypeId, year: d.year, type: 'adjustment', inc: { adjusted: d.days }, amount: d.days, reason: d.reason || 'Bulk leave import', date: new Date(actx.today), user: req.user, guard: d.days < 0 && !rule?.allowNegative });
        await audit(req, 'Leave Balance Adjusted', { employee: emp, detail: `Year: ${d.year}; Adjustment: ${d.days > 0 ? '+' : ''}${d.days}; Source: bulk import` });
      }
    },
  },

  ctc: {
    label: 'CTC components', group: 'Compensation', perm: 'ctcConfig',
    hint: 'Salary components. Type: earning, deduction, employer_contribution... as in CTC Components. Calculation Type: fixed (Amount), percentage (Percentage + Percent Of), formula (Formula). List a component after those it refers to. Status defaults to active.',
    cols: () => [col('name', 'Name', 'Basic Salary', { required: true }), col('code', 'Code', 'BASIC', { required: true }), col('type', 'Type', 'earning', { required: true }), col('calculationType', 'Calculation Type', 'fixed', { required: true, aliases: ['calculation'] }),
      col('frequency', 'Frequency', 'monthly', { required: true }), col('amount', 'Amount', '25000'), col('percentage', 'Percentage', ''), col('percentOf', 'Percent Of', ''), col('formula', 'Formula', ''), col('category', 'Category', ''),
      col('effectiveFrom', 'Effective From', '2026-04-01', { required: true }), col('status', 'Status', 'active'), col('basicWage', 'Basic Wage', 'yes'), col('includeInCtc', 'Include In CTC', ''), col('description', 'Description', '')],
    async row(v, x) {
      const code = v.code.trim().toUpperCase(), from = iso(v.effectiveFrom);
      if (!v.name.trim()) x.err('name', 'Required');
      if (!code) x.err('code', 'Required');
      else { if ((await x.ctx.components()).some((c) => c.code === code)) x.dupe(`Component ${code} already exists`); else if (x.ctx.seen.has(`ctc|${code}`)) x.dupe(`${code} appears twice in this file`); x.ctx.seen.add(`ctc|${code}`); }
      if (!from) x.err('effectiveFrom', 'Use YYYY-MM-DD or DD/MM/YYYY');
      return {
        name: v.name.trim(), code, type: slug(v.type), calculationType: slug(v.calculationType), frequency: slug(v.frequency), amount: v.amount, percentage: v.percentage, percentOf: v.percentOf, formula: v.formula,
        category: slug(v.category), effectiveFrom: from, status: v.status && slug(v.status) === 'inactive' ? 'inactive' : 'active', basicWage: yes(v.basicWage), includeInCtc: v.includeInCtc ? yes(v.includeInCtc) : undefined, description: v.description.trim(),
        ...(slug(v.calculationType) === 'statutory' ? { statutory: { kind: 'pf', side: /employer/i.test(v.type) ? 'employer' : 'employee' } } : {}),
      };
    },
    apply: (d, ctx) => comp.saveComponent(sub(ctx.req, { body: d, params: {} })),
  },

  ctcAssignment: {
    label: 'CTC assignment', group: 'Compensation', perm: 'ctcAssign',
    hint: 'Assigns a salary structure to each employee from an effective date. Add one column per CTC component code that needs an amount for the employee (for example BASIC, PERF); leave a cell blank to use the component\'s own configuration. Minimum-wage rules and payroll cut-offs apply.',
    template: async (ctx) => (await ctx.components()).filter((c) => c.status === 'active' && c.calculationType === 'fixed').map((c) => c.code),
    dynamic: (h) => /^[A-Za-z][A-Za-z0-9_]{0,29}$/.test(h),
    cols: () => [col('employee', 'Employee ID', 'RLC0004', { required: true, aliases: ['employeecode', 'empid'] }), col('effectiveFrom', 'Effective From', '2026-10-01', { required: true }), col('state', 'State', 'Maharashtra')],
    async row(v, x) {
      const e = await x.ctx.person(v.employee), from = iso(v.effectiveFrom), inputs = {};
      if (!e) x.err('employee', `"${v.employee}" not found`); else if (FORMER.includes(e.employmentStatus)) x.err('employee', `${e.employeeId} has left`);
      if (!from) x.err('effectiveFrom', 'Use YYYY-MM-DD or DD/MM/YYYY');
      const known = new Set((await x.ctx.components()).map((c) => c.code));
      for (const [code, val] of Object.entries(v.extras || {})) {
        if (!known.has(code)) x.err('effectiveFrom', `Column ${code} is not a CTC component code`);
        else if (!Number.isFinite(Number(val)) || Number(val) < 0) x.err('effectiveFrom', `${code}: enter an amount, 0 or more`);
        else inputs[code] = Number(val);
      }
      if (e && from) { if (x.ctx.seen.has(`asg|${e._id}|${from}`)) x.dupe('Same employee and effective date appear twice in this file'); x.ctx.seen.add(`asg|${e._id}|${from}`); }
      if (e && from && !x.errored()) {
        try { const { result } = await comp.runCalc(x.ctx.req, { inputs, state: v.state || '' }, from); if (result.minimumWage.blocked) x.err('effectiveFrom', `Below the minimum wage (${result.minimumWage.calculatedWage} vs ${result.minimumWage.applicableMinimumWage})`); } catch (err) { x.err('effectiveFrom', msgOf(err)); }
      }
      return { employeeId: e && String(e._id), effectiveFrom: from, state: v.state.trim(), inputs };
    },
    async apply(d, ctx) {
      const emp = await Employee.findOne({ _id: d.employeeId, organizationId: ctx.req.org });
      await comp.assignSalary(ctx.req, emp, { effectiveFrom: d.effectiveFrom, state: d.state || undefined, inputs: d.inputs });
    },
  },

  shiftAssignments: {
    label: 'Attendance assignments', group: 'Attendance', perm: 'shiftManagement', maxRows: 2000,
    hint: 'Assigns a shift (Shift Code) or a rotation (Rotation name) to each employee from Effective From, optionally until Effective To. Earlier assignments are cut short, never deleted.',
    cols: () => [col('employee', 'Employee ID', 'RLC0004', { required: true, aliases: ['employeecode', 'empid'] }), col('shift', 'Shift Code', 'GEN', { aliases: ['shift', 'shiftname'] }), col('rotation', 'Rotation', ''), col('from', 'Effective From', '2026-11-01', { required: true, aliases: ['from'] }),
      col('to', 'Effective To', '', { aliases: ['to'] }), col('remark', 'Remark', 'Moved to the night team')],
    async row(v, x) {
      const e = await x.ctx.person(v.employee), from = iso(v.from), to = v.to ? iso(v.to) : null, d = {};
      if (!e) x.err('employee', `"${v.employee}" not found`); else if (FORMER.includes(e.employmentStatus)) x.err('employee', `${e.employeeId} has left`);
      else if (String(e._id) === String(x.ctx.req.user.employeeId) && x.ctx.req.role !== 'super_admin') x.err('employee', 'You cannot change your own shift. Ask another admin');
      if (!from) x.err('from', 'Use YYYY-MM-DD or DD/MM/YYYY');
      if (to === undefined) x.err('to', 'Use YYYY-MM-DD or DD/MM/YYYY'); else if (to && from && to < from) x.err('to', 'Before Effective From');
      const sk = v.shift.trim().toLowerCase(), rk = v.rotation.trim().toLowerCase();
      if (sk && rk) x.err('shift', 'Give a shift or a rotation, not both');
      else if (sk) { const s = (await x.ctx.shifts()).find((q) => q.code.toLowerCase() === sk || q.name.toLowerCase() === sk); if (!s) x.err('shift', `"${v.shift}" is not a shift`); else if (!s.active) x.err('shift', `${s.name} is inactive`); else d.shiftId = String(s._id); }
      else if (rk) { const r = (await x.ctx.rotations()).find((q) => q.name.toLowerCase() === rk); if (!r) x.err('rotation', `"${v.rotation}" is not a rotation`); else if (!r.active) x.err('rotation', `${r.name} is inactive`); else d.rotationId = String(r._id); }
      else x.err('shift', 'Give a shift or a rotation');
      if (e && from) { if (x.ctx.seen.has(`sh|${e._id}|${from}`)) x.dupe('Same employee and effective date appear twice in this file'); x.ctx.seen.add(`sh|${e._id}|${from}`); }
      return { employeeId: e && String(e._id), ...d, from, to: to || undefined, remark: v.remark.trim().slice(0, 200) || undefined };
    },
    async apply(d, ctx) {
      const { req, actx } = ctx, emp = await Employee.findOne({ _id: d.employeeId, organizationId: req.org });
      const target = d.shiftId ? { shift: d.shiftId } : { rotation: d.rotationId };
      const shift = d.shiftId && (await Shift.findById(d.shiftId)), rot = d.rotationId && (await ShiftRotation.findById(d.rotationId));
      const newLabel = shift ? SH.labelOf(SH.snapshotOf(shift)) : `Rotation: ${rot.name}`;
      const cur = await SH.resolveOne(actx, emp, d.from);
      if (cur.assigned && String(cur.assignment.shift || '') === String(target.shift || '') && String(cur.assignment.rotation || '') === String(target.rotation || '') && !d.to && !cur.assignment.effectiveTo) throw new HttpError(409, 'Already on this assignment');
      const previousLabel = cur.via === 'rotation' ? `Rotation: ${(await ShiftRotation.findById(cur.assignment.rotation).select('name').lean())?.name}` : cur.assigned ? SH.labelOf(cur.shift) : `${SH.labelOf(cur.shift)} · default`;
      await shifts.place(req.org, emp, target, d.from, d.to, req.user);
      await ShiftChange.create({ organizationId: req.org, employee: emp._id, kind: cur.assigned ? 'changed' : 'assigned', previousLabel, newLabel, effectiveFrom: new Date(d.from), effectiveTo: d.to ? new Date(d.to) : undefined, bulk: true, remark: d.remark, changedBy: req.user._id, changedByName: req.user.name, changedAt: new Date() });
    },
  },

  activate: {
    label: 'Bulk activation', group: 'People', perm: 'importCenter',
    hint: 'Brings inactive or on-hold employees back to Active and re-enables their login. People who left through resignation or termination cannot be reactivated here.',
    cols: () => [col('employee', 'Employee ID', 'RLC0004', { required: true, aliases: ['employeecode', 'empid'] }), col('reason', 'Reason', 'Returned from sabbatical')],
    async row(v, x) {
      const e = await x.ctx.person(v.employee);
      if (!e) x.err('employee', `"${v.employee}" not found`);
      else if (e.employmentStatus === 'active') x.dupe(`${e.employeeId} is already active`);
      else if (['resigned', 'terminated'].includes(e.employmentStatus)) x.err('employee', `${e.employeeId} has ${e.employmentStatus === 'resigned' ? 'resigned' : 'been terminated'} and cannot be reactivated here`);
      else if (e.employmentStatus === 'notice_period') x.err('employee', `${e.employeeId} is serving notice. Withdraw the separation instead`);
      if (e) { if (x.ctx.seen.has(`act|${e._id}`)) x.dupe('Appears twice in this file'); x.ctx.seen.add(`act|${e._id}`); }
      return { employeeId: e && String(e._id), reason: v.reason.trim().slice(0, 300) };
    },
    async apply(d, ctx) {
      const { req } = ctx, emp = await Employee.findOne({ _id: d.employeeId, organizationId: req.org });
      emp.employmentStatus = 'active';
      await emp.save();
      await User.updateMany({ organizationId: req.org, employeeId: emp._id, status: 'inactive' }, { status: 'active' });
      await audit(req, 'Employee Activated', { employee: emp, detail: 'Source: bulk activation', reason: d.reason });
    },
  },

  deactivate: {
    label: 'Bulk deactivation', group: 'People', perm: 'importCenter',
    hint: 'Marks employees Inactive and removes their login at once; the record and history stay. For a resignation or termination use Separation, which keeps notice, clearance and F&F. A Reason is required.',
    cols: () => [col('employee', 'Employee ID', 'RLC0004', { required: true, aliases: ['employeecode', 'empid'] }), col('reason', 'Reason', 'Long leave without pay', { required: true })],
    async row(v, x) {
      const e = await x.ctx.person(v.employee);
      if (!e) x.err('employee', `"${v.employee}" not found`);
      else if (String(e._id) === String(x.ctx.req.user.employeeId)) x.err('employee', 'You cannot deactivate yourself');
      else if (e.employmentStatus === 'inactive') x.dupe(`${e.employeeId} is already inactive`);
      else if (FORMER.includes(e.employmentStatus)) x.err('employee', `${e.employeeId} has already left`);
      else if (await Separation.exists({ organizationId: x.ctx.req.org, employee: e._id, status: { $in: ['pending', 'approved'] } })) x.err('employee', `${e.employeeId} has an open separation. Complete or withdraw it first`);
      if (!v.reason.trim()) x.err('reason', 'Required');
      if (e) { if (x.ctx.seen.has(`deact|${e._id}`)) x.dupe('Appears twice in this file'); x.ctx.seen.add(`deact|${e._id}`); }
      return { employeeId: e && String(e._id), reason: v.reason.trim().slice(0, 300) };
    },
    async apply(d, ctx) {
      const { req } = ctx, emp = await Employee.findOne({ _id: d.employeeId, organizationId: req.org });
      emp.employmentStatus = 'inactive';
      await emp.save();
      await onLeaving(emp);
      await audit(req, 'Employee Deactivated', { employee: emp, detail: 'Source: bulk deactivation', reason: d.reason });
    },
  },
};

const IMPORT_MODULE = { attendance: 'attendance', attendanceDelete: 'attendance', shiftAssignments: 'attendance', leaves: 'leave', ctc: 'payroll', ctcAssignment: 'payroll' };
const allowed = (req, spec) => PERMISSIONS[spec.perm].includes(req.role);
const specOf = async (req) => {
  const spec = TYPES[req.params.type];
  if (!spec || spec.href) throw new HttpError(404, 'Unknown import type');
  const mod = IMPORT_MODULE[req.params.type];
  if (mod) await assertEnabled(req.org, mod, { req, source: 'import_center', detail: req.params.type });
  if (!allowed(req, spec)) throw new HttpError(403, 'You do not have permission to do this');
  return spec;
};

// ---------- engine ----------
const analyse = async (req, spec, file) => {
  const ctx = await makeCtx(req);
  const cols = spec.cols(ctx);
  const headerOf = Object.fromEntries(cols.flatMap((c) => [c.label, ...c.aliases].map((a) => [a.toLowerCase().replace(/[^a-z0-9]/g, ''), c.key])));
  const labels = Object.fromEntries(cols.map((c) => [c.key, c.label]));
  const { rows, ignored } = await sheet.readFile(file, { headerOf, required: cols.filter((c) => c.required).map((c) => c.key), labels, noRows: 'The file has no data rows', maxRows: spec.maxRows, dynamic: spec.dynamic });
  const out = [];
  for (const { row, values } of rows) {
    const v = { extras: values.extras, ...Object.fromEntries(cols.map((c) => [c.key, String(values[c.key] instanceof Date ? iso(values[c.key]) : values[c.key] ?? '')])) };
    for (const c of cols) if (values[c.key] instanceof Date && /^(checkin|checkout)$/.test(c.key)) v[c.key] = values[c.key];
    const errors = [], dupes = [];
    const x = { ctx, err: (field, msg) => errors.push(`${labels[field] || field}: ${msg}`), dupe: (m) => dupes.push(m), errored: () => errors.length > 0 };
    let data = {};
    try { data = await spec.row(v, x); } catch (e) { errors.push(msgOf(e)); }
    out.push({ row, status: dupes.length ? 'duplicate' : errors.length ? 'error' : 'ok', who: v[cols[0].key], detail: cols.slice(1, 4).map((c) => v[c.key]).filter(Boolean).join(' · '), messages: [...dupes, ...errors], data });
  }
  const count = (s) => out.filter((r) => r.status === s).length;
  return { rows: out, ignored, summary: { total: out.length, valid: count('ok'), errors: count('error'), duplicates: count('duplicate') }, ctx };
};
const strip = ({ data, ...rest }) => rest;

router.get('/', async (req, res) => {
  const ent = await getEntitlements(req.org);
  const types = Object.entries(TYPES).filter(([key, s]) => allowed(req, s) && (!IMPORT_MODULE[key] || ent[IMPORT_MODULE[key]])).map(([key, s]) => ({
    key, label: s.label, group: s.group, hint: s.hint, href: s.href, destructive: !!s.destructive,
    columns: s.cols ? s.cols().map((c) => ({ label: c.label, required: c.required })) : [], extraColumns: !!s.dynamic,
  }));
  const history = await ImportLog.find({ organizationId: req.org }).sort({ createdAt: -1 }).limit(15).lean();
  res.json({ types, history: history.map((h) => ({ id: h._id, type: h.type, label: TYPES[h.type]?.label || h.type, fileName: h.fileName, created: h.created, skipped: h.skipped, total: h.total, by: h.byName, at: h.createdAt })) });
});

router.get('/:type/template', async (req, res) => {
  const spec = await specOf(req), ctx = await makeCtx(req);
  const cols = spec.cols(ctx), extra = spec.template ? await spec.template(ctx) : [];
  const rows = [[...cols.map((c) => c.label), ...extra], [...cols.map((c) => c.sample), ...extra.map(() => '')]];
  if (req.query.format === 'xlsx') {
    res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${req.params.type}-import-template.xlsx"` });
    return res.send(await sheet.sheetBuf(rows));
  }
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${req.params.type}-import-template.csv"` });
  res.send(sheet.csv(rows));
});

router.post('/:type/validate', async (req, res) => {
  const a = await analyse(req, await specOf(req), req.body.file);
  res.json({ summary: a.summary, ignoredColumns: a.ignored, rows: a.rows.map(strip) });
});

// Re-checks the same file (nothing is trusted from the preview). With problem rows it refuses unless the caller chose to skip them.
router.post('/:type', async (req, res) => {
  const spec = await specOf(req), a = await analyse(req, spec, req.body.file);
  const problems = a.summary.errors + a.summary.duplicates;
  if (problems && req.body.skipInvalid !== true) return res.status(409).json({ error: `${problems} row${problems === 1 ? '' : 's'} cannot be imported. Fix them, or choose to skip them. Nothing was imported.`, summary: a.summary, rows: a.rows.map(strip) });
  const created = [], skipped = a.rows.filter((r) => r.status !== 'ok').map((r) => ({ ...strip(r) }));
  for (const r of a.rows.filter((q) => q.status === 'ok')) {
    try { await spec.apply(r.data, a.ctx); created.push({ row: r.row, who: r.who, detail: r.detail }); } catch (e) { skipped.push({ row: r.row, status: 'error', who: r.who, detail: r.detail, messages: [msgOf(e)] }); }
  }
  skipped.sort((p, q) => p.row - q.row);
  await audit(req, `Import: ${spec.label}`, { detail: `Created: ${created.length}; Skipped: ${skipped.length}` });
  await ImportLog.create({ organizationId: req.org, type: req.params.type, fileName: String(req.body.file?.name || '').slice(0, 120), created: created.length, skipped: skipped.length, total: a.summary.total, byName: req.user.name });
  if (created.length) await Notification.create({ organizationId: req.org, audience: 'admins', title: `${spec.label} imported`, message: `${created.length} row${created.length === 1 ? '' : 's'} imported${skipped.length ? `, ${skipped.length} skipped` : ''}.` });
  res.status(created.length ? 201 : 200).json({ created, skipped, summary: { ...a.summary, created: created.length, skipped: skipped.length } });
});

module.exports = router;
module.exports.TYPES = TYPES;
