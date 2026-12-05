// Phase 8: reporting engine. Every report is a definition in REPORTS; the routes, exports and scheduled runs all go through run()/rowsOf(),
// so a report shows (and exports, and emails) exactly what its viewer is allowed to see - the scope is applied here, in the database query, never in the browser.
//
// Four kinds of report:
//   day      one row per employee per day (derived by attendance.daysFor, so weekly offs / holidays / leave are right), streamed in employee batches
//   summary  one row per employee for a month (Monthly Attendance, Muster Roll)
//   query    rows come straight from one collection with database sort / skip / limit (Employee, Leave, Regularization, ...)
// Nothing here loads the whole organization at once: employees are read in batches of BATCH, and only the requested page is kept
// (unless a column sort needs every row, which is capped at MAX_SORT_ROWS).
const mongoose = require('mongoose');
const { Employee, Master, Shift, LeaveType, LeaveRequest, LeaveBalance, Regularization, AttendancePunch, AuditLog, AttendanceLock, LeaveRecord, ATT_STATUSES, LEAVE_STATUSES, REG_TYPES, FORMER } = require('./models');
const A = require('./attendance');
const SH = require('./shifts');
const LV = require('./leave');
const { maskAadhaar, maskPan } = require('./crypto');
const { HttpError, bad, isId, esc, PERMISSIONS } = require('./lib');
const { getEntitlements, MODULE_MAP } = require('./entitlements');

const GROUP_MODULE = { Attendance: 'attendance', Leave: 'leave', Payroll: 'payroll', Recruitment: 'recruitment', Onboarding: 'onboarding' };
const moduleOfReport = (id) => {
  const d = id === MUSTER.id ? MUSTER : REPORTS[id];
  return d ? GROUP_MODULE[d.group] || null : null;
};

const HRR = ['super_admin', 'hr_admin'];
const STAFF = [...HRR, 'manager'];
const EVERYONE = [...STAFF, 'employee'];
const BATCH = 200;
const MAX_SORT_ROWS = 100000;
const MAX_RANGE_DAYS = 366;
const oid = (v) => new mongoose.Types.ObjectId(String(v));
const nameOf = (e) => `${e.firstName} ${e.lastName}`;

const LABEL = { present: 'Present', absent: 'Absent', half_day: 'Half Day', weekly_off: 'Weekly Off', holiday: 'Holiday', leave: 'Leave', wfh: 'Work From Home', on_duty: 'On Duty', missed_punch: 'Missing Punch' };
// Muster Roll codes
const CODES = { present: 'P', absent: 'A', leave: 'L', weekly_off: 'WO', holiday: 'H', half_day: 'HD', wfh: 'WFH', on_duty: 'OD', missed_punch: 'MP' };
const CODE_LEGEND = Object.entries(CODES).map(([status, code]) => ({ code, status, label: LABEL[status] }));
const EMP_STATUS_LABEL = { active: 'Active', probation: 'Probation', notice_period: 'Notice Period', on_hold: 'On Hold', resigned: 'Resigned', terminated: 'Terminated', inactive: 'Inactive' };
const REG_LABEL = { missing_checkin: 'Missing Check-in', missing_checkout: 'Missing Check-out', wrong_punch: 'Wrong Punch', wrong_status: 'Wrong Attendance Status' };
const LEAVE_LABEL = { draft: 'Draft', pending: 'Pending', approved: 'Approved', rejected: 'Rejected', cancelled: 'Cancelled' };

// ---------- environment: who is asking ----------
// role is the *effective* role (a Super Admin in Employee Mode is an employee). Scheduled runs build this from the schedule's creator.
const envFor = async (req) => ({ org: req.org, role: req.role, empId: req.user.employeeId, user: req.user, ctx: await A.loadCtx(req.org), entitlements: await getEntitlements(req.org) });
const envForUser = async (user) => ({ org: user.organizationId, role: user.role, empId: user.employeeId, user, ctx: await A.loadCtx(user.organizationId), entitlements: await getEntitlements(user.organizationId) });

// The employees this role may see. Never matches "null" managers: an unlinked account sees nobody.
const scopeOf = (env) => (HRR.includes(env.role) ? {} : !env.empId ? { _id: null } : env.role === 'manager' ? { reportingManagerId: env.empId } : { _id: env.empId });
const colVisible = (env, c) => (!c.perm || PERMISSIONS[c.perm].includes(env.role)) && (!c.hr || HRR.includes(env.role));

// ---------- time helpers ----------
const tfmt = new Map();
const hm = (d, tz) => {
  if (!d) return '';
  if (!tfmt.has(tz)) tfmt.set(tz, new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }));
  return tfmt.get(tz).format(d);
};
const monthBounds = (month) => ({ from: `${month}-01`, to: new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 0)).toISOString().slice(0, 10) });
const diffDays = (a, b) => Math.round((Date.parse(a) - Date.parse(b)) / 864e5);
const round2 = (n) => Math.round(n * 100) / 100;

// ---------- columns ----------
const col = (key, label, o = {}) => ({ key, label, ...o });
const EMP_COLS = [col('code', 'Emp ID', { w: 9, sort: 'employeeId' }), col('name', 'Employee', { w: 18, sort: 'firstName' }), col('department', 'Department'), col('designation', 'Designation', { w: 16 }), col('location', 'Location'),
  col('businessUnit', 'Business Unit'), col('employeeType', 'Employee Type'), col('manager', 'Manager', { w: 16 })];
const pick = (keys, from = EMP_COLS) => from.filter((c) => keys.includes(c.key));
const DAY_COLS = [col('date', 'Date', { w: 10 }), ...EMP_COLS, col('shift', 'Shift', { w: 22 }), col('status', 'Status', { w: 12 }),
  col('checkIn', 'Check-in', { w: 8 }), col('checkOut', 'Check-out', { w: 8 }), col('totalHours', 'Total Hrs', { num: true, w: 8 }), col('effectiveHours', 'Effective Hrs', { num: true, w: 9 }),
  col('breakHours', 'Break Hrs', { num: true, w: 8 }), col('lateBy', 'Late (min)', { num: true, w: 8 }), col('earlyBy', 'Early (min)', { num: true, w: 8 }), col('source', 'Source', { w: 9 }), col('remarks', 'Remarks', { w: 18 })];
const SUMMARY_COLS = [...EMP_COLS,
  col('workingDays', 'Working Days', { num: true, w: 8 }), col('present', 'Present', { num: true, w: 7 }), col('absent', 'Absent', { num: true, w: 7 }), col('halfDay', 'Half Day', { num: true, w: 7 }), col('leave', 'Leave', { num: true, w: 7 }),
  col('wfh', 'WFH', { num: true, w: 6 }), col('onDuty', 'On Duty', { num: true, w: 7 }), col('weeklyOff', 'Weekly Off', { num: true, w: 7 }), col('holiday', 'Holiday', { num: true, w: 7 }), col('missedPunch', 'Missing Punch', { num: true, w: 8 }),
  col('lateDays', 'Late Days', { num: true, w: 7 }), col('earlyDays', 'Early Days', { num: true, w: 7 }), col('totalHours', 'Total Hrs', { num: true, w: 8 }), col('effectiveHours', 'Effective Hrs', { num: true, w: 9 })];

const DAY_FILTERS = ['from', 'to', 'employeeId', 'employeeCode', 'departmentId', 'designationId', 'locationId', 'businessUnitId', 'employeeTypeId', 'managerId', 'shiftId', 'status', 'q'];
const dayDef = (id, title, description, o) => ({ id, title, description, kind: 'day', roles: EVERYONE, range: 'range', filters: o.filters || DAY_FILTERS, columns: DAY_COLS, keep: () => true, statuses: ATT_STATUSES, ...o });

// ---------- tallies (the totals shown above a report) ----------
const T = (key, label, value, hint) => ({ key, label, value, hint });
const bump = (o, k, n = 1) => { o[k] = (o[k] || 0) + n; };
const tallyDay = (acc, row, en) => {
  bump(acc.by, row.statusKey); acc.days++; acc.emps.add(row._emp);
  if (en.att?.lateByMinutes > 0) { acc.late++; acc.lateMin += en.att.lateByMinutes; acc.lateMax = Math.max(acc.lateMax, en.att.lateByMinutes); acc.lateEmps.add(row._emp); }
  if (en.att?.earlyByMinutes > 0) { acc.early++; acc.earlyMin += en.att.earlyByMinutes; acc.earlyMax = Math.max(acc.earlyMax, en.att.earlyByMinutes); acc.earlyEmps.add(row._emp); }
  if (row.statusKey === 'missed_punch') bump(acc.mp, en.att?.checkIn ? 'out' : 'in');
  bump(acc.shifts, row.shift || 'None');
};
const newDayAcc = () => ({ by: {}, days: 0, emps: new Set(), late: 0, lateMin: 0, lateMax: 0, lateEmps: new Set(), early: 0, earlyMin: 0, earlyMax: 0, earlyEmps: new Set(), mp: {}, shifts: {} });
const statusTotals = (a, employees) => [T('employees', 'Total Employees', employees), T('present', 'Present', a.by.present || 0), T('absent', 'Absent', a.by.absent || 0), T('leave', 'Leave', a.by.leave || 0), T('halfDay', 'Half Day', a.by.half_day || 0),
  T('wfh', 'WFH', a.by.wfh || 0), T('onDuty', 'On Duty', a.by.on_duty || 0), T('weeklyOff', 'Weekly Off', a.by.weekly_off || 0), T('holiday', 'Holiday', a.by.holiday || 0), T('missedPunch', 'Missing Punch', a.by.missed_punch || 0)];

// ---------- definitions ----------
const REPORTS = {};
const add = (d) => { REPORTS[d.id] = d; };

add(dayDef('attendance', 'Attendance Report', 'Every employee-day in the period with status, punches and hours.', {
  group: 'Attendance', defaultColumns: ['date', 'code', 'name', 'department', 'shift', 'status', 'checkIn', 'checkOut', 'effectiveHours', 'lateBy'],
  totals: (a, n, single) => statusTotals(a, n).map((t) => (single || t.key === 'employees' ? t : { ...t, hint: 'employee-days' })),
}));
add(dayDef('daily', 'Daily Attendance', 'Attendance of everyone on one day.', {
  group: 'Attendance', range: 'date', filters: DAY_FILTERS.filter((k) => !['from', 'to'].includes(k)).concat('date'), defaultColumns: ['code', 'name', 'department', 'shift', 'status', 'checkIn', 'checkOut', 'effectiveHours', 'lateBy', 'earlyBy'],
  totals: (a, n) => statusTotals(a, n),
}));
add({
  id: 'monthly', title: 'Monthly Attendance', description: 'One row per employee: days present, absent, on leave and hours worked in the month.', group: 'Attendance', kind: 'summary', roles: EVERYONE, range: 'month',
  filters: ['month', 'employeeId', 'employeeCode', 'departmentId', 'designationId', 'locationId', 'businessUnitId', 'employeeTypeId', 'managerId', 'shiftId', 'q'], columns: SUMMARY_COLS,
  defaultColumns: ['code', 'name', 'department', 'workingDays', 'present', 'absent', 'halfDay', 'leave', 'wfh', 'onDuty', 'weeklyOff', 'holiday', 'missedPunch', 'lateDays', 'effectiveHours'],
});
add(dayDef('late', 'Late Coming Report', 'Days an employee checked in after the shift start plus grace period.', {
  group: 'Attendance', keep: (en) => en.att?.lateByMinutes > 0, defaultColumns: ['date', 'code', 'name', 'department', 'shift', 'checkIn', 'lateBy', 'status'],
  totals: (a) => [T('late', 'Late Instances', a.late), T('employees', 'Employees Late', a.lateEmps.size), T('avg', 'Average Late (min)', a.late ? Math.round(a.lateMin / a.late) : 0), T('max', 'Longest (min)', a.lateMax)],
}));
add(dayDef('early', 'Early Leaving Report', 'Days an employee checked out before the shift end.', {
  group: 'Attendance', keep: (en) => en.att?.earlyByMinutes > 0, defaultColumns: ['date', 'code', 'name', 'department', 'shift', 'checkOut', 'earlyBy', 'status'],
  totals: (a) => [T('early', 'Early Exits', a.early), T('employees', 'Employees', a.earlyEmps.size), T('avg', 'Average Early (min)', a.early ? Math.round(a.earlyMin / a.early) : 0), T('max', 'Longest (min)', a.earlyMax)],
}));
add(dayDef('missing-punch', 'Missing Punch Report', 'Days with a check-in but no check-out, or a check-out with no check-in.', {
  group: 'Attendance', keep: (en, row) => row.statusKey === 'missed_punch', defaultColumns: ['date', 'code', 'name', 'department', 'shift', 'checkIn', 'checkOut', 'status'],
  totals: (a) => [T('days', 'Missing Punches', a.days), T('employees', 'Employees', a.emps.size), T('out', 'Missing Check-out', a.mp.out || 0), T('in', 'Missing Check-in', a.mp.in || 0)],
}));
add(dayDef('absent', 'Absent Report', 'Days an employee was absent without leave.', {
  group: 'Attendance', keep: (en, row) => row.statusKey === 'absent', defaultColumns: ['date', 'code', 'name', 'department', 'designation', 'shift', 'status'],
  totals: (a) => [T('days', 'Absent Days', a.days), T('employees', 'Employees Absent', a.emps.size)],
}));
add(dayDef('wfh', 'WFH Report', 'Days worked from home.', {
  group: 'Attendance', keep: (en, row) => row.statusKey === 'wfh', defaultColumns: ['date', 'code', 'name', 'department', 'manager', 'checkIn', 'checkOut', 'effectiveHours', 'remarks'],
  totals: (a) => [T('days', 'WFH Days', a.days), T('employees', 'Employees', a.emps.size)],
}));
add(dayDef('on-duty', 'On Duty Report', 'Days on official duty away from the office.', {
  group: 'Attendance', keep: (en, row) => row.statusKey === 'on_duty', defaultColumns: ['date', 'code', 'name', 'department', 'manager', 'checkIn', 'checkOut', 'effectiveHours', 'remarks'],
  totals: (a) => [T('days', 'On Duty Days', a.days), T('employees', 'Employees', a.emps.size)],
}));
add(dayDef('shift', 'Shift Report', 'Which shift each employee worked on each day.', {
  group: 'Attendance', defaultColumns: ['date', 'code', 'name', 'department', 'shift', 'checkIn', 'checkOut', 'lateBy', 'earlyBy', 'status'],
  totals: (a) => [T('days', 'Employee-days', a.days), T('employees', 'Employees', a.emps.size), ...Object.entries(a.shifts).sort((x, y) => y[1] - x[1]).slice(0, 4).map(([n, v], i) => T('shift' + i, n, v, 'days'))],
}));

// --- query reports ---
const EMPLOYEE_COLS = [...EMP_COLS, col('officialEmail', 'Official Email', { w: 22, sort: 'officialEmail' }), col('dateOfJoining', 'Date of Joining', { w: 11, sort: 'dateOfJoining' }), col('employmentStatus', 'Status', { w: 11, sort: 'employmentStatus' }),
  col('subDepartment', 'Sub-department'), col('jobLevel', 'Job Level'), col('hrManager', 'HR Manager', { w: 16 }), col('gender', 'Gender', { hr: true, w: 8 }), col('dateOfBirth', 'Date of Birth', { hr: true, w: 11 }),
  col('mobile', 'Mobile', { hr: true }), col('personalEmail', 'Personal Email', { hr: true, w: 22 }), col('aadhaar', 'Aadhaar (masked)', { perm: 'sensitiveExport' }), col('pan', 'PAN (masked)', { perm: 'sensitiveExport' })];
const QUERY_FILTERS = ['employeeId', 'employeeCode', 'departmentId', 'designationId', 'locationId', 'businessUnitId', 'employeeTypeId', 'managerId', 'q'];
add({
  id: 'employee', title: 'Employee Report', description: 'Employee master data with organization details. Aadhaar and PAN appear (masked) only for users holding the sensitive-export permission.', group: 'Employee', kind: 'query', roles: STAFF, range: 'optional',
  filters: [...QUERY_FILTERS, 'from', 'to', 'employmentStatus'], columns: EMPLOYEE_COLS, defaultColumns: ['code', 'name', 'department', 'designation', 'location', 'businessUnit', 'employeeType', 'manager', 'dateOfJoining', 'employmentStatus'], formerOk: true,
});
add({
  id: 'directory', title: 'Employee Directory', description: 'Who is who: name, role, location and official contact for current employees.', group: 'Employee', kind: 'query', roles: STAFF, range: 'none',
  filters: QUERY_FILTERS, columns: EMPLOYEE_COLS.filter((c) => ['code', 'name', 'designation', 'department', 'location', 'businessUnit', 'manager', 'officialEmail'].includes(c.key)),
  defaultColumns: ['code', 'name', 'designation', 'department', 'location', 'officialEmail', 'manager'],
});
add({
  id: 'leave', title: 'Leave Report', description: 'Leave requests overlapping the period, with status and approver.', group: 'Leave', kind: 'query', roles: EVERYONE, range: 'range',
  filters: [...QUERY_FILTERS, 'from', 'to', 'leaveTypeId', 'status'], statuses: LEAVE_STATUSES.filter((s) => s !== 'draft'),
  columns: [col('requestNo', 'Request No', { w: 11, sort: 'requestNo' }), ...pick(['code', 'name', 'department']), col('leaveType', 'Leave Type', { w: 14 }), col('fromDate', 'From', { w: 10, sort: 'fromDate' }), col('toDate', 'To', { w: 10, sort: 'toDate' }),
    col('days', 'Days', { num: true, w: 6, sort: 'days' }), col('halfDay', 'Half Day', { w: 9 }), col('paid', 'Paid', { w: 6 }), col('status', 'Status', { w: 10, sort: 'status' }), col('appliedOn', 'Applied On', { w: 10, sort: 'submittedAt' }), col('decidedOn', 'Decided On', { w: 10, sort: 'decidedAt' }), col('decidedBy', 'Decided By', { w: 14 })],
  defaultColumns: ['requestNo', 'code', 'name', 'department', 'leaveType', 'fromDate', 'toDate', 'days', 'status', 'appliedOn', 'decidedBy'], sortDefault: 'fromDate', dirDefault: -1,
});
add({
  id: 'leave-balance', title: 'Leave Balance Report', description: 'Opening, accrued, used and available leave per employee and leave type for a leave year.', group: 'Leave', kind: 'query', roles: EVERYONE, range: 'year',
  filters: [...QUERY_FILTERS, 'leaveTypeId'],
  columns: [...pick(['code', 'name', 'department']).map((c) => ({ ...c, sort: c.key === 'code' ? 'e.employeeId' : 'e.firstName' })), col('leaveType', 'Leave Type', { w: 14 }),
    ...['opening', 'accrued', 'adjusted', 'carriedForward', 'used', 'pending', 'encashed', 'expired'].map((k) => col(k, { carriedForward: 'Carried Fwd' }[k] || k[0].toUpperCase() + k.slice(1), { num: true, w: 8, sort: k })), col('available', 'Available', { num: true, w: 9 })],
  defaultColumns: ['code', 'name', 'department', 'leaveType', 'opening', 'accrued', 'adjusted', 'carriedForward', 'used', 'pending', 'available'],
});
add({
  id: 'regularization', title: 'Attendance Regularization Report', description: 'Regularization requests for the period and what became of them.', group: 'Attendance', kind: 'query', roles: EVERYONE, range: 'range',
  filters: [...QUERY_FILTERS, 'from', 'to', 'status', 'type'], statuses: ['pending', 'approved', 'rejected'], types: REG_TYPES,
  columns: [col('date', 'Date', { w: 10, sort: 'date' }), ...pick(['code', 'name', 'department']), col('type', 'Type', { w: 16, sort: 'type' }), col('requestedCheckIn', 'Requested In', { w: 9 }), col('requestedCheckOut', 'Requested Out', { w: 9 }), col('requestedStatus', 'Requested Status', { w: 12 }),
    col('reason', 'Reason', { w: 24 }), col('status', 'Status', { w: 9, sort: 'status' }), col('appliedOn', 'Applied On', { w: 10, sort: 'createdAt' }), col('decidedBy', 'Decided By', { w: 14 }), col('decidedOn', 'Decided On', { w: 10 })],
  defaultColumns: ['date', 'code', 'name', 'department', 'type', 'requestedCheckIn', 'requestedCheckOut', 'status', 'appliedOn', 'decidedBy'], sortDefault: 'date', dirDefault: -1,
});
const MOVES = { 'Employee Created': ['joined', 'Joined'], 'Department Changed': ['department', 'Department Transfer'], 'Designation Changed': ['designation', 'Designation Change'], 'Manager Changed': ['manager', 'Manager Change'], 'Employee Status Changed': ['status', 'Status Change'],
  'Location Changed': ['location', 'Location Transfer'], 'Business Unit Changed': ['businessUnit', 'Business Unit Change'], 'Employee Type Changed': ['employeeType', 'Employee Type Change'], 'Job Level Changed': ['jobLevel', 'Job Level Change'] };
add({
  id: 'movement', title: 'Employee Movement Report', description: 'Joiners, transfers, promotions, manager and status changes (including exits) recorded in the period.', group: 'Employee', kind: 'query', roles: STAFF, range: 'range',
  filters: [...QUERY_FILTERS, 'from', 'to', 'type'], types: Object.values(MOVES).map((m) => m[0]), formerOk: true,
  columns: [col('date', 'Date', { w: 10, sort: 'at' }), ...pick(['code', 'name', 'department']), col('type', 'Movement', { w: 18 }), col('from', 'From', { w: 18 }), col('to', 'To', { w: 18 }), col('changedBy', 'Changed By', { w: 14 })],
  defaultColumns: ['date', 'code', 'name', 'department', 'type', 'from', 'to', 'changedBy'], sortDefault: 'date', dirDefault: -1,
});

// The Muster Roll has its own page but is listed in the catalog too
const MUSTER = { id: 'muster-roll', title: 'Muster Roll', description: 'Monthly attendance matrix: one row per employee, one column per date, with the day-by-day code and a summary.', group: 'Attendance', kind: 'muster', roles: EVERYONE, link: 'muster-roll', range: 'month',
  filters: ['month', 'employeeId', 'employeeCode', 'departmentId', 'locationId', 'businessUnitId', 'employeeTypeId', 'shiftId', 'q'], columns: [], defaultColumns: [] };

const defOf = (id, env) => {
  const d = REPORTS[id];
  if (!d) throw new HttpError(404, 'Report not found');
  const mod = GROUP_MODULE[d.group];
  if (mod && !env.entitlements?.[mod]) throw new HttpError(403, `${MODULE_MAP[mod]?.label || mod} is disabled for your organization.`, { code: 'MODULE_DISABLED', module: mod });
  if (!d.roles.includes(env.role)) throw new HttpError(403, 'You do not have permission to view this report');
  return d;
};

const catalogFor = (env) => [...Object.values(REPORTS), MUSTER].filter((d) => d.roles.includes(env.role) && (!GROUP_MODULE[d.group] || env.entitlements?.[GROUP_MODULE[d.group]])).map((d) => ({
  id: d.id, title: d.title, description: d.description, group: d.group, kind: d.kind, link: d.link, range: d.range, filters: d.filters, statuses: d.statuses, types: d.types,
  columns: d.columns.filter((c) => colVisible(env, c)).map((c) => ({ key: c.key, label: c.label, num: !!c.num, sortable: sortable(d, c) })), defaultColumns: d.defaultColumns,
}));

// A column can be sorted when the database can sort it (query reports) or when every row is gathered first (day / summary reports).
const sortable = (d, c) => (d.kind === 'query' ? !!c.sort : c.key !== 'remarks');

// ---------- parameters ----------
const pickCols = (d, env, raw) => {
  const avail = d.columns.filter((c) => colVisible(env, c));
  const want = String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
  const chosen = want.length ? avail.filter((c) => want.includes(c.key)) : [];
  return chosen.length ? chosen : avail.filter((c) => d.defaultColumns.includes(c.key));
};

const parseFilters = (query, env, d) => {
  const errors = {}, f = {}, today = env.ctx.today, allow = new Set(d.filters || []);
  const has = (k) => allow.has(k) && query[k] !== undefined && query[k] !== '';
  for (const k of ['employeeId', 'departmentId', 'designationId', 'locationId', 'businessUnitId', 'employeeTypeId', 'managerId', 'leaveTypeId']) {
    if (has(k)) { if (!isId(String(query[k]))) errors[k] = 'Invalid selection'; else f[k] = String(query[k]); }
  }
  if (has('shiftId')) { if (query.shiftId === 'default' || isId(String(query.shiftId))) f.shiftId = String(query.shiftId); else errors.shiftId = 'Invalid selection'; }
  if (has('employeeCode')) f.employeeCode = String(query.employeeCode).trim().slice(0, 30).toUpperCase();
  if (has('q')) f.q = String(query.q).trim().slice(0, 100);
  if (has('employmentStatus')) { if (EMP_STATUS_LABEL[query.employmentStatus]) f.employmentStatus = query.employmentStatus; else errors.employmentStatus = 'Invalid status'; }
  if (has('status')) { if ((d.statuses || []).includes(query.status)) f.status = query.status; else errors.status = 'Invalid status'; }
  if (has('type')) { if ((d.types || []).includes(query.type)) f.type = query.type; else errors.type = 'Invalid type'; }

  const ymd = (k) => { if (!A.isYmd(String(query[k]))) { errors[k] = 'Enter a valid date'; return null; } return String(query[k]); };
  if (d.range === 'range' || d.range === 'optional') {
    const from = has('from') ? ymd('from') : null, to = has('to') ? ymd('to') : null;
    if (d.range === 'range') {
      f.to = to || today; f.from = from || (to ? A.addDays(to, -29) : today.slice(0, 8) + '01');
      if (!errors.from && !errors.to && f.from > f.to) errors.from = 'Must be on or before the end date';
      else if (!errors.from && !errors.to && diffDays(f.to, f.from) >= MAX_RANGE_DAYS) errors.from = 'Choose a range of one year or less';
    } else { if (from) f.from = from; if (to) f.to = to; if (f.from && f.to && f.from > f.to) errors.from = 'Must be on or before the end date'; }
  } else if (d.range === 'date') {
    f.from = f.to = (has('date') ? ymd('date') : today) || today;
  } else if (d.range === 'month') {
    const m = has('month') ? String(query.month) : today.slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m) || m < '2000-01' || m > '2100-12') errors.month = 'Use YYYY-MM';
    else { f.month = m; Object.assign(f, monthBounds(m)); }
  } else if (d.range === 'year') {
    const y = query.year === undefined || query.year === '' ? +today.slice(0, 4) : parseInt(query.year, 10);
    if (!(y >= 2000 && y <= 2100)) errors.year = 'Enter a valid year'; else f.year = y;
  }
  if (Object.keys(errors).length) throw bad(errors);
  return f;
};
// What the viewer actually narrowed on: names only, for the audit trail
const appliedNames = (f) => Object.keys(f).filter((k) => !['sort', 'dir'].includes(k));

const parsePaging = (q) => ({ limit: Math.min(Math.max(parseInt(q.limit) || 25, 1), 200), page: Math.max(parseInt(q.page) || 1, 1) });
const parseSort = (d, env, q) => {
  const key = String(q.sort || '');
  const c = d.columns.find((x) => x.key === key && colVisible(env, x));
  const dir = q.dir === 'desc' ? -1 : q.dir === 'asc' ? 1 : null;
  return c && sortable(d, c) ? { key, col: c, dir: dir ?? 1 } : { key: null, dir: dir ?? d.dirDefault ?? 1 };
};

// ---------- employees in scope ----------
const empQuery = (env, f, d) => {
  const and = [scopeOf(env)], m = {};
  for (const k of ['departmentId', 'designationId', 'locationId', 'businessUnitId', 'employeeTypeId']) if (f[k]) m[k] = f[k];
  if (f.managerId) m.reportingManagerId = f.managerId;
  if (f.employeeId) m._id = f.employeeId;
  if (f.employeeCode) m.employeeId = new RegExp('^' + esc(f.employeeCode));
  if (f.employmentStatus) m.employmentStatus = f.employmentStatus;
  else if (!d?.formerOk) m.employmentStatus = { $nin: FORMER };
  and.push(m);
  if (f.q) and.push({ searchText: new RegExp(esc(f.q.toLowerCase())) });
  return { organizationId: env.org, $and: and };
};
const unrestricted = (env, f) => HRR.includes(env.role) && !f.employeeId && !f.employeeCode && !f.q && !['departmentId', 'designationId', 'locationId', 'businessUnitId', 'employeeTypeId', 'managerId', 'employmentStatus'].some((k) => f[k]);
// null = no employee restriction beyond the organization; otherwise the matching employee ids
// (people who have left keep their leave / regularization history, so those reports include them)
const idsFor = async (env, f) => (unrestricted(env, f) ? null : (await Employee.find(empQuery(env, f, { formerOk: true })).select('_id').lean()).map((e) => e._id));

const loadNames = async (org) => new Map((await Master.find({ organizationId: org }).select('name').lean()).map((m) => [String(m._id), m.name]));
const peopleOf = async (org, emps) => {
  const ids = [...new Set(emps.flatMap((e) => [e.reportingManagerId, e.hrManagerId]).filter(Boolean).map(String))];
  return new Map((await Employee.find({ organizationId: org, _id: { $in: ids } }).select('firstName lastName').lean()).map((p) => [String(p._id), nameOf(p)]));
};
const empFields = (e, names, people) => ({
  _emp: String(e._id), code: e.employeeId, name: nameOf(e), department: names.get(String(e.departmentId)) || '', designation: names.get(String(e.designationId)) || '', location: names.get(String(e.locationId)) || '',
  businessUnit: names.get(String(e.businessUnitId)) || '', employeeType: names.get(String(e.employeeTypeId)) || '', manager: people.get(String(e.reportingManagerId)) || '',
});
const empMap = async (env, ids) => {
  const emps = await Employee.find({ organizationId: env.org, _id: { $in: ids } }).lean();
  const [names, people] = await Promise.all([loadNames(env.org), peopleOf(env.org, emps)]);
  return new Map(emps.map((e) => [String(e._id), empFields(e, names, people)]));
};

async function* empBatches(q, size = BATCH) {
  let last = null;
  for (;;) {
    const emps = await Employee.find(last ? { $and: [q, { employeeId: { $gt: last } }] } : q).sort({ employeeId: 1 }).limit(size).lean();
    if (!emps.length) return;
    yield emps;
    if (emps.length < size) return;
    last = emps[emps.length - 1].employeeId;
  }
}

// ---------- day rows ----------
const shiftLabel = (s) => (s?.name ? SH.labelOf(s) : '');
const shiftMatches = (sh, id) => (id === 'default' ? !sh?.shiftId : String(sh?.shiftId) === id);
const dayRow = (env, en, names, people) => {
  const a = en.att, tz = env.ctx.tz;
  return {
    ...empFields(en.emp, names, people), id: `${en.emp._id}|${en.ymd}`, _date: en.ymd, date: en.ymd, shift: shiftLabel(en.shift), status: LABEL[en.status] || en.status, statusKey: en.status,
    checkIn: hm(a?.checkIn, tz), checkOut: hm(a?.checkOut, tz), totalHours: a?.totalHours ?? 0, effectiveHours: a?.effectiveHours ?? 0, breakHours: a?.breakHours ?? 0,
    lateBy: a?.lateByMinutes || 0, earlyBy: a?.earlyByMinutes || 0, source: a?.source || '', remarks: [a?.remarks, en.note].filter(Boolean).join('; '),
  };
};
const byOrder = (emps) => { const o = new Map(emps.map((e, i) => [String(e._id), i])); return (a, b) => o.get(String(a.emp._id)) - o.get(String(b.emp._id)) || (a.ymd < b.ymd ? -1 : a.ymd > b.ymd ? 1 : 0); };

const dayBatch = async (env, d, f, emps, names, st) => {
  const people = await peopleOf(env.org, emps);
  const entries = (await A.daysFor(env.ctx, emps, f.from, f.to)).sort(byOrder(emps)), out = [];
  for (const en of entries) {
    if (f.shiftId && !shiftMatches(en.shift, f.shiftId)) continue;
    const row = dayRow(env, en, names, people);
    if (!d.keep(en, row)) continue;
    tallyDay(st.acc, row, en);
    if (f.status && row.statusKey !== f.status) continue;
    out.push(row);
  }
  return out;
};

// ---------- summaries (Monthly Attendance, Muster Roll) ----------
const summarize = (entries) => {
  const s = { workingDays: 0, present: 0, absent: 0, halfDay: 0, leave: 0, wfh: 0, onDuty: 0, weeklyOff: 0, holiday: 0, missedPunch: 0, lateDays: 0, earlyDays: 0, totalHours: 0, effectiveHours: 0 };
  const key = { present: 'present', absent: 'absent', half_day: 'halfDay', leave: 'leave', wfh: 'wfh', on_duty: 'onDuty', weekly_off: 'weeklyOff', holiday: 'holiday', missed_punch: 'missedPunch' };
  for (const en of entries) {
    s[key[en.status]]++;
    if (en.att?.lateByMinutes > 0) s.lateDays++;
    if (en.att?.earlyByMinutes > 0) s.earlyDays++;
    s.totalHours += en.att?.totalHours || 0; s.effectiveHours += en.att?.effectiveHours || 0;
  }
  s.workingDays = entries.length - s.weeklyOff - s.holiday;
  s.totalHours = round2(s.totalHours); s.effectiveHours = round2(s.effectiveHours);
  return s;
};
const SUM_KEYS = ['workingDays', 'present', 'absent', 'halfDay', 'leave', 'wfh', 'onDuty', 'weeklyOff', 'holiday', 'missedPunch', 'lateDays', 'earlyDays', 'totalHours', 'effectiveHours'];
const newSumAcc = () => ({ employees: 0, ...Object.fromEntries(SUM_KEYS.map((k) => [k, 0])) });
const addSum = (acc, s) => { acc.employees++; for (const k of SUM_KEYS) acc[k] += s[k]; };
const sumTotals = (a) => [T('employees', 'Employees', a.employees), T('present', 'Present', a.present, 'days'), T('absent', 'Absent', a.absent, 'days'), T('halfDay', 'Half Day', a.halfDay, 'days'), T('leave', 'Leave', a.leave, 'days'),
  T('wfh', 'WFH', a.wfh, 'days'), T('onDuty', 'On Duty', a.onDuty, 'days'), T('weeklyOff', 'Weekly Off', a.weeklyOff, 'days'), T('holiday', 'Holiday', a.holiday, 'days'), T('missedPunch', 'Missing Punch', a.missedPunch, 'days'),
  T('totalHours', 'Total Hours', round2(a.totalHours)), T('effectiveHours', 'Effective Hours', round2(a.effectiveHours))];

// rows for a batch of employees: { row (with summary), entries }
const summaryBatch = async (env, f, emps, names, { muster } = {}) => {
  const [people, entries] = await Promise.all([peopleOf(env.org, emps), A.daysFor(env.ctx, emps, f.from, f.to)]);
  const by = new Map();
  for (const en of entries) { const k = String(en.emp._id); (by.get(k) || by.set(k, []).get(k)).push(en); }
  const out = [];
  for (const e of emps) {
    const ens = (by.get(String(e._id)) || []).sort((a, b) => (a.ymd < b.ymd ? -1 : 1));
    if (f.shiftId && !ens.some((en) => shiftMatches(en.shift, f.shiftId))) continue;
    const s = summarize(ens), row = { ...empFields(e, names, people), id: String(e._id), ...s, summary: s };
    if (muster) {
      const n = +f.to.slice(8), cells = new Array(n).fill(null);
      for (const en of ens) cells[+en.ymd.slice(8) - 1] = CODES[en.status];
      Object.assign(row, { cells, shift: shiftLabel(ens[ens.length - 1]?.shift) });
    }
    out.push(row);
  }
  return out;
};

// ---------- the row stream shared by pages and exports ----------
// Yields filtered rows in the report's default order (employee, then date) and feeds the totals. `st` = { acc, employees }.
async function* rowsOf(env, d, f, st, names) {
  const q = empQuery(env, f, d);
  if (d.kind === 'day') {
    for await (const emps of empBatches(q)) yield* await dayBatch(env, d, f, emps, names, st);
  } else {
    for await (const emps of empBatches(q)) for (const r of await summaryBatch(env, f, emps, names, { muster: d.kind === 'muster' })) { addSum(st.acc, r.summary); yield r; }
  }
}
const newState = (d) => ({ acc: d.kind === 'day' ? newDayAcc() : newSumAcc() });
const totalsOf = (d, st, employees, f) => (d.kind === 'day' ? d.totals(st.acc, employees, f.from === f.to) : sumTotals(st.acc));

const cmp = (a, b) => (typeof a === 'number' && typeof b === 'number' ? a - b : String(a ?? '').localeCompare(String(b ?? ''), undefined, { numeric: true }));
const sortRows = (rows, key, dir) => rows.sort((a, b) => dir * cmp(a[key], b[key]));

// ---------- query reports ----------
const mkSort = (field, dir, ...tie) => Object.fromEntries([[field, dir], ...tie.filter((t) => t[0] !== field)]);
const empFind = async (env, f, d, o) => {
  const q = empQuery(env, f, d);
  const dateQ = {};
  if (f.from) dateQ.$gte = A.dayDate(f.from);
  if (f.to) dateQ.$lte = A.dayDate(f.to);
  if (d.id === 'employee' && (f.from || f.to)) q.$and.push({ dateOfJoining: dateQ });
  return q;
};
const QUERY = {
  employee: {
    where: (env, f, d) => empFind(env, f, d),
    async fetch(env, f, d, { skip, limit, sort, dir }) {
      const q = await this.where(env, f, d), field = d.columns.find((c) => c.key === sort?.key)?.sort || 'employeeId';
      const emps = await Employee.find(q).sort(mkSort(field, dir, ...(field === 'firstName' ? [['lastName', dir]] : []), ['employeeId', 1])).skip(skip).limit(limit).lean();
      const [names, people] = await Promise.all([loadNames(env.org), peopleOf(env.org, emps)]);
      const sensitive = PERMISSIONS.sensitiveExport.includes(env.role);
      return emps.map((e) => ({
        ...empFields(e, names, people), id: String(e._id), officialEmail: e.officialEmail, dateOfJoining: e.dateOfJoining ? A.ymdOf(e.dateOfJoining) : '', employmentStatus: EMP_STATUS_LABEL[e.employmentStatus] || e.employmentStatus, statusKey: e.employmentStatus,
        subDepartment: names.get(String(e.subDepartmentId)) || '', jobLevel: names.get(String(e.jobLevelId)) || '', hrManager: people.get(String(e.hrManagerId)) || '',
        ...(HRR.includes(env.role) ? { gender: e.gender || '', dateOfBirth: e.dateOfBirth ? A.ymdOf(e.dateOfBirth) : '', mobile: e.mobile || '', personalEmail: e.personalEmail || '' } : {}),
        ...(sensitive ? { aadhaar: e.aadhaarHint ? maskAadhaar(e.aadhaarHint) : '', pan: e.panHint ? maskPan(e.panHint) : '' } : {}),
      }));
    },
    count: async (env, f, d) => Employee.countDocuments(await empFind(env, f, d)),
    async totals(env, f, d) {
      const q = await empFind(env, f, d), n = (extra) => Employee.countDocuments({ $and: [q, extra] });
      const [total, active, probation, notice, hold, exited] = await Promise.all([Employee.countDocuments(q), n({ employmentStatus: 'active' }), n({ employmentStatus: 'probation' }), n({ employmentStatus: 'notice_period' }), n({ employmentStatus: 'on_hold' }), n({ employmentStatus: { $in: FORMER } })]);
      return [T('total', 'Total Employees', total), T('active', 'Active', active), T('probation', 'Probation', probation), T('notice', 'Notice Period', notice), T('hold', 'On Hold', hold), T('exited', 'Resigned / Terminated / Inactive', exited)];
    },
  },
  leave: {
    async where(env, f) {
      const ids = await idsFor(env, f);
      const m = { organizationId: oid(env.org), status: f.status || { $ne: 'draft' }, fromDate: { $lte: A.dayDate(f.to) }, toDate: { $gte: A.dayDate(f.from) } };
      if (ids) m.employee = { $in: ids };
      if (f.leaveTypeId) m.leaveType = oid(f.leaveTypeId);
      return m;
    },
    async fetch(env, f, d, { skip, limit, sort, dir }) {
      const m = await this.where(env, f), field = sort?.col?.sort || 'fromDate';
      const items = await LeaveRequest.find(m).sort(mkSort(field, dir, ['requestNo', 1])).skip(skip).limit(limit).lean();
      const [emps, types] = await Promise.all([empMap(env, items.map((i) => i.employee)), LeaveType.find({ organizationId: env.org }).select('name').lean()]);
      const tn = new Map(types.map((t) => [String(t._id), t.name])), tz = env.ctx.tz;
      return items.map((r) => {
        const last = [...r.levels].reverse().find((l) => l.actedAt);
        return { ...emps.get(String(r.employee)), id: String(r._id), requestNo: r.requestNo, leaveType: tn.get(String(r.leaveType)) || r.leaveCode, fromDate: A.ymdOf(r.fromDate), toDate: A.ymdOf(r.toDate), days: r.days,
          halfDay: r.halfDay ? `Yes (${r.halfDaySession || ''} half)`.replace(' )', ')') : 'No', paid: r.paid ? 'Paid' : 'Unpaid', status: LEAVE_LABEL[r.status], statusKey: r.status,
          appliedOn: r.submittedAt ? A.ymdIn(r.submittedAt, tz) : '', decidedOn: r.decidedAt ? A.ymdIn(r.decidedAt, tz) : '', decidedBy: r.status === 'cancelled' ? r.cancelledByName || '' : last?.actedByName || '' };
      });
    },
    count: async (env, f) => LeaveRequest.countDocuments(await QUERY.leave.where(env, f)),
    async totals(env, f) {
      const days = await LeaveRequest.aggregate([{ $match: await this.where(env, f) }, { $group: { _id: '$status', n: { $sum: 1 }, days: { $sum: '$days' } } }]);
      const g = (s, k) => days.find((x) => x._id === s)?.[k] || 0;
      return [T('total', 'Requests', days.reduce((a, x) => a + x.n, 0)), T('approved', 'Approved', g('approved', 'n')), T('pending', 'Pending', g('pending', 'n')), T('rejected', 'Rejected', g('rejected', 'n')), T('cancelled', 'Cancelled', g('cancelled', 'n')), T('days', 'Approved Days', round2(g('approved', 'days')))];
    },
  },
  'leave-balance': {
    async match(env, f) {
      const ids = await idsFor(env, f);
      return { organizationId: oid(env.org), year: f.year, ...(ids ? { employee: { $in: ids.map(oid) } } : {}), ...(f.leaveTypeId ? { leaveType: oid(f.leaveTypeId) } : {}) };
    },
    async fetch(env, f, d, { skip, limit, sort, dir }) {
      const field = sort?.col?.sort || 'e.employeeId';
      const items = await LeaveBalance.aggregate([{ $match: await this.match(env, f) }, { $lookup: { from: Employee.collection.name, localField: 'employee', foreignField: '_id', as: 'e' } }, { $unwind: '$e' },
        { $sort: { [field]: dir, ...(field === 'e.firstName' ? { 'e.lastName': dir } : {}), 'e.employeeId': 1, leaveType: 1 } }, { $skip: skip }, { $limit: limit }]);
      const [names, types] = await Promise.all([loadNames(env.org), LeaveType.find({ organizationId: env.org }).select('name').lean()]);
      const tn = new Map(types.map((t) => [String(t._id), t.name])), people = await peopleOf(env.org, items.map((i) => i.e));
      return items.map((b) => ({ ...empFields(b.e, names, people), id: String(b._id), leaveType: tn.get(String(b.leaveType)) || '', ...Object.fromEntries(['opening', 'accrued', 'adjusted', 'carriedForward', 'used', 'pending', 'encashed', 'expired'].map((k) => [k, b[k] || 0])), available: LV.availableOf(b) }));
    },
    count: async (env, f) => LeaveBalance.countDocuments(await QUERY['leave-balance'].match(env, f)),
    async totals(env, f) {
      const [g] = await LeaveBalance.aggregate([{ $match: await this.match(env, f) }, { $group: { _id: null, rows: { $sum: 1 }, emps: { $addToSet: '$employee' }, ...Object.fromEntries(['opening', 'accrued', 'adjusted', 'carriedForward', 'used', 'pending', 'encashed', 'expired', 'carriedOut'].map((k) => [k, { $sum: '$' + k }])) } }]);
      const s = g || {};
      return [T('employees', 'Employees', s.emps?.length || 0), T('opening', 'Opening', round2(s.opening || 0)), T('accrued', 'Accrued', round2(s.accrued || 0)), T('used', 'Used', round2(s.used || 0)), T('pending', 'Pending', round2(s.pending || 0)), T('available', 'Available', g ? LV.availableOf(s) : 0)];
    },
  },
  regularization: {
    async where(env, f) {
      const ids = await idsFor(env, f);
      const m = { organizationId: oid(env.org), date: { $gte: A.dayDate(f.from), $lte: A.dayDate(f.to) } };
      if (ids) m.employee = { $in: ids };
      if (f.status) m.status = f.status;
      if (f.type) m.type = f.type;
      return m;
    },
    async fetch(env, f, d, { skip, limit, sort, dir }) {
      const m = await this.where(env, f), field = sort?.col?.sort || 'date';
      const items = await Regularization.find(m).sort(mkSort(field, dir, ['createdAt', -1])).skip(skip).limit(limit).lean();
      const emps = await empMap(env, items.map((i) => i.employee)), tz = env.ctx.tz;
      return items.map((r) => {
        const last = [...(r.levels || [])].reverse().find((l) => l.actedAt);
        return { ...emps.get(String(r.employee)), id: String(r._id), date: A.ymdOf(r.date), _date: A.ymdOf(r.date), type: REG_LABEL[r.type], requestedCheckIn: hm(r.requestedCheckIn, tz), requestedCheckOut: hm(r.requestedCheckOut, tz), requestedStatus: LABEL[r.requestedStatus] || '',
          reason: r.reason, status: r.status[0].toUpperCase() + r.status.slice(1), statusKey: r.status, appliedOn: r.createdAt ? A.ymdIn(r.createdAt, tz) : '', decidedBy: last?.actedByName || '', decidedOn: last?.actedAt ? A.ymdIn(last.actedAt, tz) : '' };
      });
    },
    count: async (env, f) => Regularization.countDocuments(await QUERY.regularization.where(env, f)),
    async totals(env, f) {
      const m = await this.where(env, f), c = (s) => Regularization.countDocuments({ ...m, status: s });
      const [total, pending, approved, rejected] = await Promise.all([Regularization.countDocuments(m), c('pending'), c('approved'), c('rejected')]);
      return [T('total', 'Requests', total), T('pending', 'Pending', pending), T('approved', 'Approved', approved), T('rejected', 'Rejected', rejected)];
    },
  },
  movement: {
    async where(env, f) {
      const ids = await idsFor(env, f);
      const actions = Object.entries(MOVES).filter(([, [k]]) => !f.type || k === f.type).map(([a]) => a);
      const m = { organizationId: oid(env.org), action: { $in: actions }, employeeId: ids ? { $in: ids } : { $ne: null }, at: { $gte: A.zonedToUtc(f.from, '00:00', env.ctx.tz), $lt: A.zonedToUtc(A.addDays(f.to, 1), '00:00', env.ctx.tz) } };
      return m;
    },
    async fetch(env, f, d, { skip, limit, dir }) {
      const items = await AuditLog.find(await this.where(env, f)).sort({ at: dir, _id: dir }).skip(skip).limit(limit).lean();
      const emps = await empMap(env, items.map((i) => i.employeeId));
      return items.map((a) => {
        const [from, to] = (a.detail || '').includes(' -> ') ? a.detail.split(' -> ') : ['', a.action === 'Employee Created' ? 'Joined' : ''];
        return { ...emps.get(String(a.employeeId)), id: String(a._id), date: A.ymdIn(a.at, env.ctx.tz), type: MOVES[a.action][1], typeKey: MOVES[a.action][0], from, to, changedBy: a.userName || 'System' };
      });
    },
    count: async (env, f) => AuditLog.countDocuments(await QUERY.movement.where(env, f)),
    async totals(env, f) {
      const g = await AuditLog.aggregate([{ $match: await this.where(env, f) }, { $group: { _id: '$action', n: { $sum: 1 } } }]);
      const n = (a) => g.find((x) => x._id === a)?.n || 0;
      return [T('total', 'Movements', g.reduce((s, x) => s + x.n, 0)), T('joined', 'Joined', n('Employee Created')), T('transfers', 'Transfers', n('Department Changed') + n('Location Changed') + n('Business Unit Changed')),
        T('role', 'Designation / Level Changes', n('Designation Changed') + n('Job Level Changed')), T('manager', 'Manager Changes', n('Manager Changed')), T('status', 'Status Changes', n('Employee Status Changed') + n('Employee Type Changed'))];
    },
  },
};
QUERY.directory = { ...QUERY.employee, where: (env, f, d) => empFind(env, f, d), async totals(env, f, d) {
  const q = await empFind(env, f, d);
  const [total, depts, locs] = await Promise.all([Employee.countDocuments(q), Employee.distinct('departmentId', q), Employee.distinct('locationId', q)]);
  return [T('total', 'Employees', total), T('departments', 'Departments', depts.filter(Boolean).length), T('locations', 'Locations', locs.filter(Boolean).length)];
} };

// ---------- running a report (one page) ----------
const run = async (env, d, query) => {
  const f = parseFilters(query, env, d), { page, limit } = parsePaging(query), sort = parseSort(d, env, query), skip = (page - 1) * limit;
  const cols = pickCols(d, env, query.columns);
  let rows, total, totals;
  const wantTotals = query.totals !== '0';
  if (d.kind === 'query') {
    const Q = QUERY[d.id];
    [rows, total, totals] = await Promise.all([Q.fetch(env, f, d, { skip, limit, sort, dir: sort.dir }), Q.count(env, f, d), wantTotals ? Q.totals(env, f, d) : null]);
  } else {
    const qe = empQuery(env, f, d);
    if (d.kind !== 'day' && !f.shiftId && !wantTotals && !sort.key) { // a plain page of employees: let the database do the paging
      const emps = await Employee.find(qe).sort({ employeeId: 1 }).skip(skip).limit(limit).lean();
      const [names, n] = await Promise.all([loadNames(env.org), Employee.countDocuments(qe)]);
      rows = await summaryBatch(env, f, emps, names, { muster: d.kind === 'muster' }); total = n; totals = null;
    } else {
      const st = newState(d), names = await loadNames(env.org), all = [], win = [];
      total = 0;
      for await (const r of rowsOf(env, d, f, st, names)) {
        total++;
        if (sort.key) { if (all.length >= MAX_SORT_ROWS) throw new HttpError(400, 'Too many rows to sort. Narrow the filters or clear the sort'); all.push(r); }
        else if (total > skip && win.length < limit) win.push(r);
      }
      rows = sort.key ? sortRows(all, sort.key, sort.dir).slice(skip, skip + limit) : win;
      totals = totalsOf(d, st, d.kind === 'day' ? await Employee.countDocuments(qe) : 0, f);
    }
  }
  if (d.kind !== 'muster') { // the page carries only the columns that were asked for (plus what the row actions need), so nothing unrequested travels to the browser
    const keep = new Set([...cols.map((c) => c.key), 'id', 'statusKey', '_emp', '_date', 'code', 'name']);
    rows = rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => keep.has(k))));
  }
  return { report: { id: d.id, title: d.title, group: d.group, kind: d.kind }, filters: f, timezone: env.ctx.tz, columns: cols.map((c) => ({ key: c.key, label: c.label, num: !!c.num, sortable: sortable(d, c) })), rows, total, page, pages: Math.max(Math.ceil(total / limit), 1), limit, totals,
    sort: sort.key ? { key: sort.key, dir: sort.dir === 1 ? 'asc' : 'desc' } : null, applied: appliedNames(f) };
};

// Every row, in order, for an export (database-paged for query reports, batch-streamed for the rest). `onTotals` is unused here: exports carry rows only.
async function* exportRows(env, d, f, query) {
  const sort = parseSort(d, env, query);
  if (d.kind === 'query') {
    const Q = QUERY[d.id], size = 1000;
    for (let skip = 0; ; skip += size) {
      const rows = await Q.fetch(env, f, d, { skip, limit: size, sort, dir: sort.dir });
      yield* rows;
      if (rows.length < size) return;
    }
  }
  const names = await loadNames(env.org), st = newState(d);
  if (!sort.key) { yield* rowsOf(env, d, f, st, names); return; }
  const all = [];
  for await (const r of rowsOf(env, d, f, st, names)) { if (all.length >= MAX_SORT_ROWS) throw new HttpError(400, 'Too many rows to sort. Narrow the filters or clear the sort'); all.push(r); }
  yield* sortRows(all, sort.key, sort.dir);
}

// ---------- day detail (View details) ----------
const findInScope = async (env, id) => {
  const e = isId(String(id)) && (await Employee.findOne({ $and: [{ _id: id, organizationId: env.org }, scopeOf(env)] }).lean());
  if (!e) throw new HttpError(404, 'Employee not found');
  return e;
};
const dayDetail = async (env, empId, ymd) => {
  if (!A.isYmd(ymd)) throw bad({ date: 'Enter a valid date' });
  const e = await findInScope(env, empId), { ctx } = env, tz = ctx.tz;
  const [en] = await A.daysFor(ctx, [e], ymd, ymd), a = en?.att;
  const [names, people] = [await loadNames(env.org), await peopleOf(env.org, [e])];
  let punches = [], breaks = [];
  if (a) {
    punches = await AttendancePunch.find({ attendance: a._id, active: true }).sort({ at: 1 }).lean();
    let away = null;
    for (const p of punches) {
      if (p.type === 'break_out' || (p.type === 'out' && p !== punches[punches.length - 1])) away = p.at;
      else if ((p.type === 'break_in' || p.type === 'in') && away) { breaks.push({ from: hm(away, tz), to: hm(p.at, tz), minutes: Math.round((p.at - away) / 6e4) }); away = null; }
    }
    if (away) breaks.push({ from: hm(away, tz), to: '', minutes: null });
  }
  let leave = null;
  if (en?.status === 'leave') {
    const r = await LeaveRequest.findOne({ organizationId: env.org, employee: e._id, status: 'approved', 'dates.date': A.dayDate(ymd) }).select('requestNo leaveType leaveCode days halfDay').lean();
    if (r) leave = { requestNo: r.requestNo, type: (await LeaveType.findById(r.leaveType).select('name').lean())?.name || r.leaveCode, halfDay: r.halfDay };
    else { const lr = await LeaveRecord.findOne({ organizationId: env.org, employee: e._id, date: A.dayDate(ymd) }).lean(); if (lr) leave = { type: (await LeaveType.findById(lr.leaveTypeId).select('name').lean())?.name || 'Leave' }; }
  }
  const regs = await Regularization.find({ organizationId: env.org, employee: e._id, date: A.dayDate(ymd) }).sort({ createdAt: -1 }).select('type status reason').lean();
  const lock = await A.lockOf(ctx, ymd);
  return { ...empFields(e, names, people), date: ymd, status: en ? LABEL[en.status] : null, statusKey: en?.status || null, code2: en ? CODES[en.status] : null, note: en?.note,
    shift: shiftLabel(en?.shift), checkIn: hm(a?.checkIn, tz), checkOut: hm(a?.checkOut, tz), breaks, breakHours: a?.breakHours ?? 0, totalHours: a?.totalHours ?? 0, effectiveHours: a?.effectiveHours ?? 0,
    lateBy: a?.lateByMinutes || 0, earlyBy: a?.earlyByMinutes || 0, source: a?.source || null, remarks: a?.remarks, leave, locked: !!lock,
    regularizations: regs.map((r) => ({ type: REG_LABEL[r.type], status: r.status, reason: r.reason })) };
};

// ---------- Muster Roll ----------
const runMuster = async (env, query) => {
  const f = parseFilters(query, env, MUSTER), data = await run(env, { ...MUSTER, columns: SUMMARY_COLS, defaultColumns: [] }, query);
  const days = Array.from({ length: +f.to.slice(8) }, (_, i) => { const date = A.addDays(f.from, i), dow = new Date(date).getUTCDay(); return { d: i + 1, date, dow: ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'][dow], future: date > env.ctx.today }; });
  return { ...data, month: f.month, days, legend: CODE_LEGEND, lock: await musterLock(env, f.month), summaryColumns: SUMMARY_COLS.filter((c) => c.num).map((c) => ({ key: c.key, label: c.label })) };
};

const lockView = (l) => ({ id: String(l._id), active: l.active, reason: l.reason, lockedBy: l.lockedByName, lockedAt: l.lockedAt, unlockedBy: l.unlockedByName, unlockedAt: l.unlockedAt, unlockReason: l.unlockReason });
const musterLock = async (env, month) => {
  const [docs, dateLocks] = await Promise.all([AttendanceLock.find({ organizationId: env.org, scope: 'month', key: month }).sort({ lockedAt: -1 }).limit(20).lean(),
    AttendanceLock.find({ organizationId: env.org, scope: 'date', active: true, key: new RegExp('^' + month + '-') }).select('key').lean()]);
  const active = docs.find((l) => l.active);
  return { month, locked: !!active, current: active ? lockView(active) : null, history: docs.map(lockView), lockedDates: dateLocks.map((l) => l.key).sort() };
};
const lockMuster = async (env, month, reason) => {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month || '') || month > env.ctx.today.slice(0, 7)) throw bad({ month: 'Choose a month that is not in the future' });
  if (await AttendanceLock.exists({ organizationId: env.org, key: month, active: true })) throw new HttpError(409, 'This month is already locked');
  try { await AttendanceLock.create({ organizationId: env.org, scope: 'month', key: month, reason: String(reason || '').trim().slice(0, 300) || 'Muster Roll locked', lockedBy: env.user._id, lockedByName: env.user.name }); } catch (e) { throw e.code === 11000 ? new HttpError(409, 'This month is already locked') : e; }
  return musterLock(env, month);
};
const unlockMuster = async (env, month, reason) => {
  const why = String(reason || '').trim().slice(0, 300);
  if (!why) throw bad({ reason: 'A reason is required' });
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month || '')) throw bad({ month: 'Use YYYY-MM' });
  const l = await AttendanceLock.findOneAndUpdate({ organizationId: env.org, scope: 'month', key: month, active: true }, { active: false, unlockedBy: env.user._id, unlockedByName: env.user.name, unlockedAt: new Date(), unlockReason: why });
  if (!l) throw new HttpError(409, 'This month is not locked');
  return musterLock(env, month);
};

// ---------- filter options and employee search ----------
const filterOptions = async (env) => {
  const allowAtt = env.entitlements?.attendance !== false;
  const allowLeave = env.entitlements?.leave !== false;
  const [masters, shifts, types, mgrIds] = await Promise.all([
    Master.find({ organizationId: env.org, kind: { $in: ['department', 'designation', 'location', 'businessUnit', 'employeeType'] }, active: true }).select('name kind').sort({ name: 1 }).lean(),
    allowAtt ? Shift.find({ organizationId: env.org, active: true }).select('name code').sort({ name: 1 }).lean() : [],
    allowLeave ? LeaveType.find({ organizationId: env.org }).select('name code').sort({ name: 1 }).lean() : [],
    HRR.includes(env.role) ? Employee.distinct('reportingManagerId', { organizationId: env.org, employmentStatus: { $nin: FORMER } }) : [],
  ]);
  const of = (k) => masters.filter((m) => m.kind === k).map((m) => ({ value: String(m._id), label: m.name }));
  const mgrs = (await Employee.find({ organizationId: env.org, _id: { $in: mgrIds.filter(Boolean) } }).select('firstName lastName employeeId').sort({ employeeId: 1 }).limit(500).lean()).map((m) => ({ value: String(m._id), label: `${nameOf(m)} (${m.employeeId})` }));
  return { departments: of('department'), designations: of('designation'), locations: of('location'), businessUnits: of('businessUnit'), employeeTypes: of('employeeType'),
    shifts: allowAtt ? [{ value: 'default', label: 'General (organization default)' }, ...shifts.map((s) => ({ value: String(s._id), label: `${s.name} (${s.code})` }))] : [],
    leaveTypes: allowLeave ? types.map((t) => ({ value: String(t._id), label: `${t.name} (${t.code})` })) : [],
    managers: mgrs };
};
const searchEmployees = async (env, q) => {
  const s = String(q || '').trim().toLowerCase().slice(0, 60);
  const filter = { organizationId: env.org, $and: [scopeOf(env), s ? { searchText: new RegExp(esc(s)) } : {}] };
  return (await Employee.find(filter).select('firstName lastName employeeId').sort({ employeeId: 1 }).limit(15).lean()).map((e) => ({ value: String(e._id), label: `${nameOf(e)} (${e.employeeId})`, code: e.employeeId }));
};

// ---------- audit (names of filters only, never values) ----------
const logAudit = (env, action, detail) => AuditLog.create({ organizationId: env.org, userId: env.user?._id, userName: env.user?.name || 'System', action, detail });

module.exports = { HRR, STAFF, EVERYONE, REPORTS, MUSTER, CODES, CODE_LEGEND, LABEL, moduleOfReport, envFor, envForUser, scopeOf, catalogFor, defOf, parseFilters, parsePaging, run, runMuster, exportRows, empQuery, loadNames, peopleOf, summaryBatch, rowsOf, newState, totalsOf,
  dayDetail, musterLock, lockMuster, unlockMuster, filterOptions, searchEmployees, pickCols, parseSort, logAudit, appliedNames, monthBounds, sortRows, MAX_SORT_ROWS, SUMMARY_COLS, hm, round2 };
