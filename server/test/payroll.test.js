// Payroll Phase 1: periods, eligibility, calculation (proration, LOP, inputs), exceptions, status flow, locking, audit, RBAC, tenancy.
// Runs against the throwaway hrms_test database. Salary figures are test data created through the API; the app ships with none.
process.env.NODE_ENV = 'test';
require('dotenv').config({ quiet: true });
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const seed = require('../seed');
const app = require('../app');
const { Organization, User, Employee, Attendance, LeaveType, LeaveRequest, Separation, AuditLog, CtcComponent, PfConfig, WageRule, PayrollPeriod, PayrollRecord, PayrollInput, PayrollException, PayrollConfig, Master } = require('../models');

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const ok = (r, s = 200) => { assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
const as = async (email, host, pw = PW) => { const a = request.agent(app); if (host) a.set('Host', host); ok(await a.post('/api/auth/login').send({ email, password: pw })); return a; };
const CT = '/api/compensation', PR = '/api/payroll';
let sa, hrAdmin, manager, employee, acme, orgId, A = {}, period, rows;
const emp = {}; // code -> employee doc
const APRIL = { payrollMonth: '2026-04', startDate: '2026-04-01', endDate: '2026-04-30', cutoffDate: '2026-04-25', paymentDate: '2026-05-01' };
const dates = (from, to) => { const out = []; for (let d = Date.parse(from); d <= Date.parse(to); d += 864e5) out.push(new Date(d)); return out; };
const present = (e, from, to, over = {}) => Attendance.insertMany(dates(from, to).map((date) => ({ organizationId: orgId, employee: e._id, date, status: over[date.toISOString().slice(0, 10)] || 'present' })));
const row = async (code) => ok(await sa.get(`${PR}/periods/${period.id}/records/${(emp[code] || emp.JOIN)._id}`));
const exc = async (code, q = '') => ok(await sa.get(`${PR}/periods/${period.id}/exceptions?employeeId=${emp[code]._id}${q}`)).items;

before(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test' });
  await seed({ reset: true });
  await Promise.all([CtcComponent.init(), PayrollPeriod.init(), PayrollRecord.init()]);
  [sa, hrAdmin, manager, employee] = await Promise.all(['admin', 'hr', 'manager', 'employee'].map((n) => as(`${n}@demohrms.com`)));
  const org = await Organization.findOne({ code: 'RLC' }); orgId = org._id;
  const other = await Organization.create({ name: 'Acme', code: 'ACM', subdomain: 'acme' });
  await User.create({ organizationId: other._id, email: 'sa@acme.test', name: 'Acme SA', role: 'super_admin', passwordHash: await bcrypt.hash('Acme@12345', 4) });
  acme = await as('sa@acme.test', 'acme.hrms.theroylegalconsultant.com', 'Acme@12345');

  // salary structure (all test data): BASIC + HRA(40% of BASIC) + a monthly bonus, PF employee/employer on BASIC (ceiling 15000), a fixed deduction
  const comp = (o) => ({ effectiveFrom: '2026-01-01', status: 'active', frequency: 'monthly', type: 'earning', calculationType: 'fixed', amount: 0, ...o });
  for (const c of [
    comp({ name: 'Basic', code: 'BASIC', amount: 30000, basicWage: true, displayOrder: 1 }),
    comp({ name: 'HRA', code: 'HRA', calculationType: 'percentage', percentage: 40, percentOf: 'BASIC', displayOrder: 2 }),
    comp({ name: 'Monthly Bonus', code: 'BONUSM', amount: 1000, category: 'bonus', displayOrder: 3 }),
    comp({ name: 'PF Employee', code: 'PFEE', type: 'deduction', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employee' }, displayOrder: 4 }),
    comp({ name: 'PF Employer', code: 'PFER', type: 'employer_contribution', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employer' }, displayOrder: 5 }),
    comp({ name: 'Prof Tax', code: 'PTAX', type: 'deduction', amount: 200, displayOrder: 6 }),
  ]) ok(await sa.post(`${CT}/ctc-components`).send(c), 201);
  ok(await sa.post(`${CT}/pf-configs`).send({ employeeRate: 12, employerRate: 12, wageCeiling: 15000, applicableComponents: ['BASIC'], effectiveFrom: '2026-01-01', status: 'active' }), 201);

  // the people on this payroll; everyone else is held out so the run stays small
  const keep = ['RLC0004', 'RLC0005', 'RLC0006', 'RLC0007', 'RLC0008', 'RLC0009', 'RLC0010', 'RLC0015'];
  await Employee.updateMany({ organizationId: orgId, employeeId: { $nin: keep } }, { payrollEligible: false });
  for (const c of keep) emp[c] = await Employee.findOne({ organizationId: orgId, employeeId: c });
  const mkEmp = (n, code, extra) => Employee.create({ organizationId: orgId, employeeId: code, firstName: n, lastName: 'Test', officialEmail: `${n.toLowerCase()}@payroll.test`, departmentId: emp.RLC0004.departmentId, designationId: emp.RLC0004.designationId, locationId: emp.RLC0004.locationId, currentState: 'West Bengal', ...extra });
  emp.JOIN = await mkEmp('Joiner', 'PAY001', { dateOfJoining: new Date('2026-04-16') });
  emp.HOLD = await mkEmp('Onhold', 'PAY002', { dateOfJoining: new Date('2025-01-01'), employmentStatus: 'on_hold' });
  emp.GONE = await mkEmp('Gone', 'PAY003', { dateOfJoining: new Date('2024-01-01'), employmentStatus: 'resigned' });
  emp.LATE = await mkEmp('Later', 'PAY004', { dateOfJoining: new Date('2026-05-02') });
  const sep = (e, lwd) => Separation.create({ organizationId: orgId, employee: e._id, type: 'resignation', reason: 'test', requestedLwd: new Date(lwd), lastWorkingDay: new Date(lwd), status: 'completed' });
  await sep(emp.GONE, '2026-03-15');
  await sep(emp.RLC0007, '2026-04-20');

  for (const c of ['RLC0004', 'RLC0005', 'RLC0006', 'RLC0007', 'RLC0010', 'RLC0015']) ok(await sa.post(`${CT}/assignments`).send({ employeeId: emp[c]._id, effectiveFrom: '2026-01-01', state: 'West Bengal' }), 201);
  ok(await sa.post(`${CT}/assignments`).send({ employeeId: emp.JOIN._id, effectiveFrom: '2026-04-16', state: 'West Bengal' }), 201);
  ok(await sa.post(`${CT}/assignments`).send({ employeeId: emp.RLC0008._id, effectiveFrom: '2026-01-01', state: 'West Bengal', inputs: { BASIC: 20000 } }), 201);
  ok(await sa.post(`${CT}/assignments`).send({ employeeId: emp.RLC0008._id, effectiveFrom: '2026-04-16', state: 'West Bengal', inputs: { BASIC: 45000 } }), 201);

  await Employee.updateOne({ _id: emp.RLC0007._id }, { employmentStatus: 'resigned' }); // after the assignment (assignments are refused for people who have left)

  // attendance: present every day of April except where a test needs otherwise (Divya has none at all; Karan has no salary structure)
  for (const c of ['RLC0004', 'RLC0005', 'RLC0007', 'RLC0008', 'RLC0009', 'RLC0015']) await present(emp[c], '2026-04-01', '2026-04-30');
  await present(emp.JOIN, '2026-04-16', '2026-04-30');
  await present(emp.RLC0006, '2026-04-01', '2026-04-30', { '2026-04-06': 'absent', '2026-04-07': 'absent', '2026-04-08': 'absent', '2026-04-09': 'half_day', '2026-04-13': 'leave' });
  const lt = await LeaveType.findOne({ organizationId: orgId });
  await LeaveRequest.create({ organizationId: orgId, requestNo: 'LV-PAY-1', employee: emp.RLC0006._id, leaveType: lt._id, leaveCode: lt.code, paid: false, fromDate: new Date('2026-04-13'), toDate: new Date('2026-04-13'), year: 2026, days: 1, dates: [{ date: new Date('2026-04-13'), weight: 1 }], reason: 'test', status: 'approved' });
}, { timeout: 120000 });
after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

describe('payroll period', () => {
  test('create, validate, and refuse duplicates and overlaps', async () => {
    ok(await sa.post(`${PR}/periods`).send({ ...APRIL, endDate: '2026-03-01' }), 400);
    assert.equal((await sa.post(`${PR}/periods`).send({ ...APRIL, cutoffDate: '2026-03-01' })).status, 400);
    assert.equal((await sa.post(`${PR}/periods`).send({ ...APRIL, paymentDate: '2026-04-10' })).status, 400);
    // a frontend-supplied organizationId is ignored
    period = ok(await sa.post(`${PR}/periods`).send({ ...APRIL, organizationId: String((await Organization.findOne({ code: 'ACM' }))._id) }), 201);
    assert.equal(period.status, 'draft'); assert.equal(period.financialYear, '2026-27'); assert.equal(period.createdByName, 'Rajesh Iyer');
    assert.equal(String((await PayrollPeriod.findById(period.id)).organizationId), String(orgId));
    assert.match((await sa.post(`${PR}/periods`).send(APRIL)).body.error, /already exists/); // same month
    const ov = await sa.post(`${PR}/periods`).send({ ...APRIL, payrollMonth: '2026-05', startDate: '2026-04-20', endDate: '2026-05-19' });
    assert.equal(ov.status, 409); assert.match(ov.body.error, /overlap/);
  });
  test('a cancelled period frees its month', async () => {
    const x = ok(await sa.post(`${PR}/periods`).send({ payrollMonth: '2026-02', startDate: '2026-02-01', endDate: '2026-02-28', cutoffDate: '2026-02-25', paymentDate: '2026-03-01' }), 201);
    ok(await sa.post(`${PR}/periods/${x.id}/cancel`).send({ reason: 'entered by mistake' }));
    ok(await sa.post(`${PR}/periods`).send({ payrollMonth: '2026-02', startDate: '2026-02-01', endDate: '2026-02-28', cutoffDate: '2026-02-25', paymentDate: '2026-03-01' }), 201);
    assert.equal((await sa.post(`${PR}/periods/${x.id}/process`).send({})).status, 409); // cancelled: cannot be processed
  });
});

describe('eligibility', () => {
  test('lists who is in and out, with reasons, before processing', async () => {
    const r = ok(await sa.get(`${PR}/periods/${period.id}/eligibility?limit=200`));
    const by = Object.fromEntries(r.items.map((i) => [i.code, i]));
    for (const c of ['RLC0004', 'RLC0005', 'RLC0006', 'RLC0007', 'RLC0008', 'RLC0009', 'RLC0010', 'RLC0015', 'PAY001']) assert.equal(by[c].eligible, true, c);
    assert.equal(by.PAY002.eligible, false); assert.match(by.PAY002.reasons.join(), /On Hold/);
    assert.equal(by.PAY003.eligible, false); assert.match(by.PAY003.reasons.join(), /before this period/);
    assert.equal(by.RLC0001.eligible, false); assert.match(by.RLC0001.reasons.join(), /Held out/);
    assert.equal(by.PAY004, undefined); // joins after the period ends
    assert.match(by.PAY001.reasons.join(), /inside this period/);
    assert.match(by.RLC0009.reasons.join(), /No salary structure/); // included, and flagged
    assert.match(by.RLC0008.reasons.join(), /2 structures apply/);
    assert.match(by.RLC0007.reasons.join(), /Exit on 2026-04-20/);
    const ex = ok(await sa.get(`${PR}/periods/${period.id}/eligibility?filter=excluded&q=onhold`));
    assert.equal(ex.items.length, 1);
  });
  test('Super Admin can hold an employee out of payroll, with a reason, audited', async () => {
    const e = emp.RLC0015;
    assert.equal((await sa.put(`${PR}/employees/${e._id}/eligibility`).send({ eligible: false })).status, 400);
    ok(await sa.put(`${PR}/employees/${e._id}/eligibility`).send({ eligible: false, reason: 'Salary on hold pending case' }));
    assert.equal(ok(await sa.get(`${PR}/periods/${period.id}/eligibility?q=RLC0015`)).items[0].eligible, false);
    ok(await sa.put(`${PR}/employees/${e._id}/eligibility`).send({ eligible: true, reason: 'Case closed' }));
    assert.ok(await AuditLog.findOne({ action: 'Payroll Eligibility Removed', employeeCode: 'RLC0015', reason: 'Salary on hold pending case' }));
  });
});

describe('inputs', () => {
  test('bonus, incentive, variable pay, reimbursement, arrears, recoveries, deductions and adjustments; reasons are enforced', async () => {
    const post = (o) => sa.post(`${PR}/periods/${period.id}/inputs`).send({ employeeId: emp.RLC0004._id, ...o });
    for (const [type, amount] of [['bonus', 5000], ['incentive', 2000], ['variable_pay', 1500], ['reimbursement', 800], ['other_earning', 300], ['other_deduction', 150]]) ok(await post({ type, amount }), 201);
    assert.equal((await post({ type: 'bonus', amount: -5 })).status, 400);
    assert.equal((await post({ type: 'bonus', amount: 'abc' })).status, 400);
    assert.equal((await post({ type: 'nonsense', amount: 5 })).status, 400);
    assert.equal((await post({ type: 'manual_adjustment', amount: -200 })).status, 400); // reason missing
    assert.equal((await post({ type: 'recovery', amount: 500 })).status, 400);
    assert.equal((await sa.post(`${PR}/periods/${period.id}/inputs`).send({ employeeId: 'nope', type: 'bonus', amount: 1 })).status, 400);
    ok(await post({ type: 'manual_adjustment', amount: -200, reason: 'Wrong allowance last month' }), 201);
    ok(await post({ type: 'arrears', amount: 1000, reason: 'Revised pay for March' }), 201);
    ok(await post({ type: 'recovery', amount: 500, reason: 'Laptop advance' }), 201);
    assert.equal(ok(await sa.get(`${PR}/periods/${period.id}/inputs?employeeId=${emp.RLC0004._id}`)).items.length, 9);
    ok(await sa.post(`${PR}/periods/${period.id}/inputs`).send({ employeeId: emp.RLC0015._id, type: 'recovery', amount: 100000, reason: 'Notice recovery' }), 201); // will make net pay negative
  });
  test('manual adjustments are audited with the reason; no amounts in the log', async () => {
    const a = await AuditLog.findOne({ action: 'Payroll Manual Adjustment Added' });
    assert.equal(a.reason, 'Wrong allowance last month'); assert.equal(a.payrollMonth, '2026-04'); assert.equal(a.employeeCode, 'RLC0004'); assert.ok(a.userName);
    assert.doesNotMatch(JSON.stringify(a.toObject()), /200/);
  });
});

describe('processing and calculation', () => {
  test('process: draft -> calculated; every eligible employee has one record', async () => {
    const p = ok(await sa.post(`${PR}/periods/${period.id}/process`).send({}));
    assert.equal(p.status, 'calculated'); assert.equal(p.calcCount, 1);
    assert.equal(p.summary.eligible, 9); assert.equal(p.summary.records, 9);
    assert.equal(await PayrollRecord.countDocuments({ payrollPeriodId: period.id }), 9);
    assert.equal((await sa.post(`${PR}/periods/${period.id}/process`).send({})).status, 409); // already processed
  });
  test('full month: components come from the CTC engine', async () => {
    const r = await row('RLC0005');
    assert.equal(r.grossEarnings, 43000); assert.equal(r.deductions, 2000); assert.equal(r.netPay, 41000); assert.equal(r.employerCost, 44800); assert.equal(r.lopAmount, 0); assert.equal(r.status, 'calculated');
    const b = r.components.find((c) => c.code === 'BASIC'); assert.equal(b.amount, 30000); assert.match(b.source, /Structure from 2026-01-01/);
    assert.equal(r.components.find((c) => c.code === 'PFEE').payable, 1800);
    assert.equal(r.earnings.bonus, 1000); assert.equal(r.earnings.fixed, 42000);
  });
  test('new joiner is prorated from the joining date', async () => {
    const r = await row('PAY001');
    assert.equal(r.proration.window.from, '2026-04-16'); assert.equal(r.proration.employedDays, 15);
    assert.equal(r.grossEarnings, 21500); assert.equal(r.deductions, 1900); assert.equal(r.netPay, 19600); // Phase 2: PF is on the earned PF wage (15000, at the ceiling), not scaled by the proration factor
  });
  test('employee leaving in the period is paid to the last working day', async () => {
    const r = await row('RLC0007');
    assert.equal(r.proration.window.to, '2026-04-20'); assert.equal(r.employee.dateOfExit, '2026-04-20');
    assert.equal(r.grossEarnings, 28666.67);
  });
  test('salary change mid-month uses both structures for their own days', async () => {
    const r = await row('RLC0008');
    assert.equal(r.structure.assignments.length, 2); assert.deepEqual(r.proration.segments.map((s) => s.from), ['2026-04-01', '2026-04-16']);
    assert.equal(r.grossEarnings, 46500); assert.equal(r.netPay, 44500);
    assert.match(r.components.find((c) => c.code === 'BASIC').source, /2026-01-01.*2026-04-16/);
  });
  test('loss of pay: attendance absences, half day and unpaid leave, with sources and calculation', async () => {
    const r = await row('RLC0006');
    assert.equal(r.lop.days, 4.5); assert.equal(r.lop.amount, 6450);
    assert.deepEqual({ ...r.lop.sources }, { attendanceAbsent: 3, attendanceHalfDay: 0.5, unpaidLeave: 1, payrollAdjustment: 0 });
    assert.equal(r.lop.details.length, 5); assert.match(r.lop.calculation, /4.5 LOP/);
    assert.equal(r.attendance.absent, 3); assert.equal(r.attendance.halfDay, 1); assert.equal(r.leave.unpaidLeave, 1); assert.equal(r.leave.requests[0].requestNo, 'LV-PAY-1');
    assert.equal(r.deductions, 2000); assert.equal(r.netPay, 34550); // Phase 2: PF wage after loss of pay is still above the ceiling, so PF stays 1800
    // payroll never rewrites attendance or leave
    assert.equal(await Attendance.countDocuments({ organizationId: orgId, employee: emp.RLC0006._id, status: 'absent' }), 3);
    assert.equal((await LeaveRequest.findOne({ requestNo: 'LV-PAY-1' })).status, 'approved');
  });
  test('inputs: bonus, incentive, variable pay, reimbursement, other earnings/deductions, arrears, recoveries, adjustments', async () => {
    const r = await row('RLC0004');
    assert.equal(r.grossEarnings, 51800); assert.equal(r.earnings.bonus, 6000); assert.equal(r.earnings.incentive, 2000); assert.equal(r.earnings.variable, 1500); assert.equal(r.earnings.reimbursements, 800); assert.equal(r.earnings.otherEarnings, 300);
    assert.equal(r.arrears, 1000); assert.equal(r.adjustments, -200); assert.equal(r.deductions, 2650); assert.equal(r.netPay, 50750); assert.equal(r.employerCost, 55200);
    assert.equal(r.inputs.length, 9); assert.ok(r.inputs.some((i) => i.type === 'manual_adjustment' && i.reason));
    assert.equal(r.result.netPay, 50750);
  });
  test('loss of pay can be adjusted by payroll with a reason, without touching attendance', async () => {
    const i = ok(await sa.post(`${PR}/periods/${period.id}/inputs`).send({ employeeId: emp.RLC0005._id, type: 'lop_adjustment', amount: 3, reason: 'Unapproved absence not in attendance' }), 201);
    ok(await sa.post(`${PR}/periods/${period.id}/recalculate`).send({}));
    const r = await row('RLC0005');
    assert.equal(r.lop.days, 3); assert.equal(r.lop.sources.payrollAdjustment, 3); assert.equal(r.lop.amount, 4300); assert.equal(r.leave.leaveAdjustments, 3);
    ok(await sa.delete(`${PR}/periods/${period.id}/inputs/${i.id}`).send({ reason: 'Entered on the wrong person' }));
    ok(await sa.post(`${PR}/periods/${period.id}/recalculate`).send({ reason: 'Adjustment withdrawn' }));
    assert.equal((await row('RLC0005')).lop.days, 0);
  });
  test('recalculation replaces the result and keeps the history', async () => {
    const r = await row('RLC0005');
    assert.equal(r.calcVersion, 3); assert.equal(r.calcHistory.length, 3); assert.equal(r.calcHistory.at(-1).reason, 'Adjustment withdrawn'); assert.equal(r.calcHistory.at(-1).byName, 'Rajesh Iyer');
    assert.equal(await PayrollRecord.countDocuments({ payrollPeriodId: period.id, employeeId: emp.RLC0005._id }), 1); // replaced, not duplicated
    const p = ok(await sa.get(`${PR}/periods/${period.id}`)); assert.equal(p.calcCount, 3); assert.equal(p.lastCalculatedByName, 'Rajesh Iyer'); assert.ok(p.lastCalculatedAt);
  });
  test('configurable proration: a fixed 30-day month', async () => {
    assert.equal((await sa.put(`${PR}/config`).send({ prorationMethod: 'hourly' })).status, 400);
    ok(await sa.put(`${PR}/config`).send({ prorationMethod: 'fixed_days', fixedDays: 31 }));
    assert.equal(ok(await sa.get(`${PR}/periods/${period.id}`)).needsRecalc, true); // results no longer match the settings
    assert.equal((await sa.post(`${PR}/periods/${period.id}/review`).send({})).status, 409);
    ok(await sa.post(`${PR}/periods/${period.id}/recalculate`).send({}));
    assert.equal((await row('PAY001')).proration.divisor, 31); // joined 16th: 15 of 31 days
    assert.equal((await row('PAY001')).grossEarnings, 20806.45);
    assert.equal((await row('RLC0005')).grossEarnings, 43000); // a full month is still a full month
    ok(await sa.put(`${PR}/config`).send({ prorationMethod: 'calendar_days', fixedDays: 30 }));
    ok(await sa.post(`${PR}/periods/${period.id}/recalculate`).send({}));
    assert.equal((await row('PAY001')).grossEarnings, 21500);
  });
});

describe('exceptions', () => {
  test('missing structure, missing attendance, negative net pay', async () => {
    const no = (await exc('RLC0009')).find((x) => x.code === 'no_salary_structure');
    assert.equal(no.severity, 'error'); assert.equal((await row('RLC0009')).status, 'failed'); assert.equal((await row('RLC0009')).netPay, 0); // never silently calculated
    assert.ok((await exc('RLC0010')).some((x) => x.code === 'missing_attendance'));
    assert.ok((await exc('RLC0015')).some((x) => x.code === 'negative_net_pay'));
  });
  test('missing bank information is an error when the organization requires it', async () => {
    ok(await sa.put(`${PR}/config`).send({ prorationMethod: 'calendar_days', fixedDays: 30, requireBankInfo: true }));
    ok(await sa.post(`${PR}/periods/${period.id}/recalculate`).send({}));
    assert.ok((await exc('RLC0005')).some((x) => x.code === 'missing_bank_info' && x.severity === 'error'));
    ok(await sa.put(`${PR}/config`).send({ prorationMethod: 'calendar_days', fixedDays: 30, requireBankInfo: false }));
    ok(await sa.post(`${PR}/periods/${period.id}/recalculate`).send({}));
    assert.equal((await exc('RLC0005')).length, 0);
  });
  test('a formula error is reported for the employee, not swallowed', async () => {
    await CtcComponent.updateOne({ organizationId: orgId, code: 'BONUSM' }, { calculationType: 'formula', formula: 'MISSING_X + 1' });
    ok(await sa.post(`${PR}/periods/${period.id}/recalculate`).send({}));
    assert.ok((await exc('RLC0005')).some((x) => x.code === 'formula_error' && /MISSING_X/.test(x.message)));
    assert.equal((await row('RLC0005')).status, 'failed');
    await CtcComponent.updateOne({ organizationId: orgId, code: 'BONUSM' }, { calculationType: 'fixed', $unset: { formula: 1 }, amount: 1000 });
    ok(await sa.post(`${PR}/periods/${period.id}/recalculate`).send({}));
    assert.equal((await row('RLC0005')).status, 'calculated');
  });
  test('minimum wage: a warning rule warns, a blocking rule is an error', async () => {
    const rule = await WageRule.create({ organizationId: orgId, state: 'West Bengal', minimumWage: 100000, wagePeriod: 'monthly', effectiveFrom: new Date('2026-01-01'), status: 'active', enforcement: 'warning' });
    ok(await sa.post(`${PR}/periods/${period.id}/recalculate`).send({}));
    assert.ok((await exc('RLC0005')).some((x) => x.code === 'minimum_wage' && x.severity === 'warning'));
    await WageRule.updateOne({ _id: rule._id }, { enforcement: 'block' });
    ok(await sa.post(`${PR}/periods/${period.id}/recalculate`).send({}));
    assert.ok((await exc('RLC0005')).some((x) => x.code === 'minimum_wage' && x.severity === 'error'));
    await WageRule.deleteOne({ _id: rule._id });
    ok(await sa.post(`${PR}/periods/${period.id}/recalculate`).send({}));
    assert.equal((await exc('RLC0005')).length, 0);
  });
  test('a duplicate payroll record for the same employee and period cannot be created', async () => {
    await assert.rejects(PayrollRecord.create({ organizationId: orgId, payrollPeriodId: period.id, employeeId: emp.RLC0005._id }), /duplicate key|E11000/);
  });
});

describe('review, approval, finalization, locking, reopening', () => {
  test('the status flow is enforced', async () => {
    const id = period.id;
    assert.equal((await sa.post(`${PR}/periods/${id}/approve`).send({})).status, 409); // calculated -> approved is not allowed
    assert.equal((await sa.post(`${PR}/periods/${id}/finalize`).send({})).status, 409);
    assert.equal((await sa.post(`${PR}/periods/${id}/reopen`).send({ reason: 'trying it out' })).status, 409); // only finalized
    assert.equal((await sa.post(`${PR}/periods/${id}/cancel`).send({})).status, 400); // Phase 3: cancellable until finalization, but a calculated payroll needs a reason
    assert.equal(ok(await sa.post(`${PR}/periods/${id}/review`).send({})).status, 'under_review');
    assert.equal(ok(await sa.post(`${PR}/periods/${id}/recalculate`).send({})).status, 'calculated'); // under review -> processing -> calculated
    ok(await sa.post(`${PR}/periods/${id}/review`).send({}));
    assert.equal(ok(await sa.post(`${PR}/periods/${id}/approve`).send({})).status, 'approved');
    assert.equal((await sa.post(`${PR}/periods/${id}/recalculate`).send({})).status, 409); // approved: no direct recalculation
    assert.equal((await sa.post(`${PR}/periods/${id}/inputs`).send({ employeeId: emp.RLC0005._id, type: 'bonus', amount: 1 })).status, 423);
  });
  test('required exceptions block finalization until resolved or waived (with a note)', async () => {
    const f = await sa.post(`${PR}/periods/${period.id}/finalize`).send({});
    assert.equal(f.status, 409); assert.match(f.body.error, /exception/);
    const open = ok(await sa.get(`${PR}/periods/${period.id}/exceptions?severity=error&status=open`));
    assert.equal(open.openErrors, 3); // no structure, missing attendance, negative net pay
    for (const x of open.items) {
      assert.equal((await sa.post(`${PR}/periods/${period.id}/exceptions/${x.id}/waive`).send({})).status, 400);
      ok(await sa.post(`${PR}/periods/${period.id}/exceptions/${x.id}/waive`).send({ reason: 'Handled outside payroll this month' }));
    }
    assert.equal(ok(await sa.get(`${PR}/periods/${period.id}`)).summary.employeesWithErrors, 0);
  });
  test('finalize locks the payroll', async () => {
    const before = await row('RLC0005');
    const p = ok(await sa.post(`${PR}/periods/${period.id}/finalize`).send({}));
    assert.equal(p.status, 'finalized');
    assert.equal(await PayrollRecord.countDocuments({ payrollPeriodId: period.id, finalized: false }), 0);
    for (const [path, body] of [['process', {}], ['recalculate', {}], ['review', {}], ['approve', {}], ['finalize', {}], ['cancel', {}]]) assert.equal((await sa.post(`${PR}/periods/${period.id}/${path}`).send(body)).status, 409, path);
    assert.equal((await sa.post(`${PR}/periods/${period.id}/inputs`).send({ employeeId: emp.RLC0005._id, type: 'bonus', amount: 10 })).status, 423);
    const i = await PayrollInput.findOne({ payrollPeriodId: period.id });
    assert.equal((await sa.delete(`${PR}/periods/${period.id}/inputs/${i._id}`).send({ reason: 'trying to change finalized payroll' })).status, 423);
    const x = await PayrollException.findOne({ payrollPeriodId: period.id, status: 'open' });
    if (x) assert.equal((await sa.post(`${PR}/periods/${period.id}/exceptions/${x._id}/waive`).send({ reason: 'trying to change finalized' })).status, 423);
    // the model refuses writes to a finalized record, and attendance changes do not reach it
    const rec = await PayrollRecord.findOne({ payrollPeriodId: period.id, employeeId: emp.RLC0005._id });
    rec.netPay = 1; await assert.rejects(rec.save(), /read-only/);
    await Attendance.updateOne({ organizationId: orgId, employee: emp.RLC0005._id, date: new Date('2026-04-10') }, { status: 'absent' });
    assert.equal((await row('RLC0005')).netPay, before.netPay);
    await Attendance.updateOne({ organizationId: orgId, employee: emp.RLC0005._id, date: new Date('2026-04-10') }, { status: 'present' });
    ok(await sa.put(`${PR}/config`).send({ prorationMethod: 'fixed_days', fixedDays: 30 }));
    assert.equal(ok(await sa.get(`${PR}/periods/${period.id}`)).needsRecalc, false); // finalized payroll is unaffected by configuration changes
    ok(await sa.put(`${PR}/config`).send({ prorationMethod: 'calendar_days', fixedDays: 30 }));
  });
  test('only a reopen (with a reason) allows correction, and it must be finalized again', async () => {
    assert.equal((await sa.post(`${PR}/periods/${period.id}/reopen`).send({})).status, 400);
    assert.equal((await sa.post(`${PR}/periods/${period.id}/reopen`).send({ reason: 'x' })).status, 400);
    const p = ok(await sa.post(`${PR}/periods/${period.id}/reopen`).send({ reason: 'Wrong bonus for one employee' }));
    assert.equal(p.status, 'under_review'); assert.equal(p.reopened.length, 1); assert.equal(p.reopened[0].byName, 'Rajesh Iyer'); assert.equal(p.reopened[0].reason, 'Wrong bonus for one employee'); assert.ok(p.reopened[0].at);
    assert.equal((await sa.post(`${PR}/periods/${period.id}/finalize`).send({})).status, 409); // approval is required again
    ok(await sa.post(`${PR}/periods/${period.id}/inputs`).send({ employeeId: emp.RLC0005._id, type: 'bonus', amount: 1000 }), 201);
    assert.equal((await sa.post(`${PR}/periods/${period.id}/review`).send({})).status, 409); // inputs changed: recalculate first
    ok(await sa.post(`${PR}/periods/${period.id}/recalculate`).send({ reason: 'After reopening' }));
    assert.equal((await row('RLC0005')).grossEarnings, 44000);
    ok(await sa.post(`${PR}/periods/${period.id}/review`).send({})); ok(await sa.post(`${PR}/periods/${period.id}/approve`).send({}));
    // waived exceptions survive the recalculation because the same problems came back for the same people
    assert.equal(ok(await sa.post(`${PR}/periods/${period.id}/finalize`).send({})).status, 'finalized');
    assert.equal(await PayrollRecord.countDocuments({ payrollPeriodId: period.id, finalized: true }), 9);
  });
});

describe('results, dashboard, history, reports', () => {
  test('record table: search, filter, sort, pagination', async () => {
    const all = ok(await sa.get(`${PR}/periods/${period.id}/records?limit=3&page=2&sort=netPay&dir=desc`));
    assert.equal(all.total, 9); assert.equal(all.pages, 3); assert.equal(all.items.length, 3);
    const sorted = ok(await sa.get(`${PR}/periods/${period.id}/records?limit=50&sort=netPay&dir=desc`)).items.map((r) => r.netPay);
    assert.deepEqual(sorted, [...sorted].sort((a, b) => b - a));
    const first = all.items[0]; for (const k of ['code', 'name', 'department', 'grossEarnings', 'deductions', 'employerContributions', 'lopAmount', 'arrears', 'otherAdjustments', 'netPay', 'employerCost', 'status']) assert.ok(k in first, k);
    assert.equal(ok(await sa.get(`${PR}/periods/${period.id}/records?q=ananya`)).total, 1);
    assert.equal(ok(await sa.get(`${PR}/periods/${period.id}/records?status=skipped`)).total, 1);
    assert.ok(ok(await sa.get(`${PR}/periods/${period.id}/records`)).departments.length);
  });
  test('dashboard totals match the records', async () => {
    const d = ok(await sa.get(`${PR}/dashboard`));
    assert.equal(d.period.id, period.id); assert.equal(d.period.status, 'finalized'); assert.equal(d.eligible, 9);
    const recs = await PayrollRecord.find({ payrollPeriodId: period.id, status: { $in: ['calculated', 'with_exceptions'] } });
    const sum = (k) => Math.round(recs.reduce((s, r) => s + r[k], 0) * 100) / 100;
    assert.equal(d.processed, recs.length); assert.equal(d.employeesWithErrors, 0);
    assert.equal(d.grossEarnings, sum('grossEarnings')); assert.equal(d.deductions, sum('totalDeductions')); assert.equal(d.employerContributions, sum('totalEmployerContributions')); assert.equal(d.netPay, sum('netPay')); assert.equal(d.employerCost, sum('employerCost'));
  });
  test('history lists every employee and period; reports are generated and audited', async () => {
    const h = ok(await sa.get(`${PR}/history?employeeId=${emp.RLC0005._id}`));
    assert.equal(h.total, 1); assert.equal(h.items[0].payrollMonth, '2026-04'); assert.equal(h.items[0].finalized, true);
    const csv = await sa.get(`${PR}/reports/register?periodId=${period.id}&format=csv`);
    assert.equal(csv.status, 200); assert.match(csv.headers['content-type'], /csv/); assert.match(csv.text, /Employee ID,Name/); assert.match(csv.text, /Ananya/);
    assert.ok(ok(await sa.get(`${PR}/reports/lop?periodId=${period.id}`)).rows.length >= 1);
    assert.ok(ok(await sa.get(`${PR}/reports/department?periodId=${period.id}`)).rows.length >= 1);
    assert.equal((await sa.get(`${PR}/reports/unknown?periodId=${period.id}`)).status, 404);
    assert.ok(await AuditLog.findOne({ action: 'Payroll Report Generated' }));
  });
  test('concurrent processing: only one run wins', async () => {
    const x = ok(await sa.post(`${PR}/periods`).send({ payrollMonth: '2026-07', startDate: '2026-07-01', endDate: '2026-07-31', cutoffDate: '2026-07-25', paymentDate: '2026-08-01' }), 201);
    const rs = await Promise.all([sa.post(`${PR}/periods/${x.id}/process`).send({}), sa.post(`${PR}/periods/${x.id}/process`).send({})]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409]);
    assert.equal(await PayrollRecord.countDocuments({ payrollPeriodId: x.id }), 9); // one record per eligible employee (the April leaver is out; the May joiner is in), no duplicates
  });
});

describe('audit', () => {
  test('every payroll action is recorded with user, period, employee and reason where they apply', async () => {
    const actions = await AuditLog.distinct('action', { payrollMonth: { $exists: true } });
    for (const a of ['Payroll Period Created', 'Payroll Processed', 'Payroll Recalculated', 'Payroll Input Added', 'Payroll Manual Adjustment Added', 'Payroll Input Removed', 'Payroll Sent For Review', 'Payroll Approved', 'Payroll Finalized', 'Payroll Reopened', 'Payroll Cancelled', 'Payroll Exception Waived', 'Payroll Report Generated']) assert.ok(actions.includes(a), a);
    const re = await AuditLog.findOne({ action: 'Payroll Reopened' });
    assert.equal(re.reason, 'Wrong bonus for one employee'); assert.equal(re.userName, 'Rajesh Iyer'); assert.equal(re.payrollMonth, '2026-04'); assert.ok(re.at);
    assert.ok(await AuditLog.findOne({ action: 'Payroll Configuration Updated' }));
    // Super Admin sees the reason in the audit viewer; HR Admin does not
    assert.ok(ok(await sa.get('/api/audit?limit=100&action=Payroll%20Reopened')).items[0].reason);
    assert.equal(ok(await hrAdmin.get('/api/audit?limit=100&action=Payroll%20Reopened')).items[0].reason, undefined);
  });
});

describe('RBAC: only the Super Admin touches payroll', () => {
  const calls = (id, emp0) => [
    ['get', '/dashboard'], ['get', '/config'], ['put', '/config', { prorationMethod: 'calendar_days', fixedDays: 30 }], ['get', '/periods'], ['post', '/periods', APRIL], ['get', `/periods/${id}`],
    ['get', `/periods/${id}/eligibility`], ['put', `/employees/${emp0}/eligibility`, { eligible: false, reason: 'because' }], ['post', `/periods/${id}/process`, {}], ['post', `/periods/${id}/recalculate`, {}], ['post', `/periods/${id}/review`, {}],
    ['post', `/periods/${id}/approve`, {}], ['post', `/periods/${id}/finalize`, {}], ['post', `/periods/${id}/reopen`, { reason: 'because I can' }], ['post', `/periods/${id}/cancel`, {}], ['get', `/periods/${id}/records`], ['get', `/periods/${id}/records/${emp0}`],
    ['get', `/periods/${id}/inputs`], ['post', `/periods/${id}/inputs`, { employeeId: emp0, type: 'bonus', amount: 100 }], ['get', `/periods/${id}/exceptions`], ['post', `/periods/${id}/exceptions/${emp0}/waive`, { reason: 'because I can' }],
    ['get', '/history'], ['get', `/reports/register?periodId=${id}`],
  ];
  test('HR Admin, Manager and Employee are refused on every payroll API, and nothing changes', async () => {
    const before = await Promise.all([PayrollPeriod.countDocuments(), PayrollRecord.countDocuments(), PayrollInput.countDocuments(), PayrollConfig.findOne({ organizationId: orgId }).lean()]);
    for (const [who, a] of [['hr', hrAdmin], ['manager', manager], ['employee', employee]]) {
      for (const [m, path, body] of calls(period.id, String(emp.RLC0005._id))) {
        const r = await a[m](PR + path).send(body);
        assert.equal(r.status, 403, `${who} ${m} ${path}`);
      }
    }
    const after = await Promise.all([PayrollPeriod.countDocuments(), PayrollRecord.countDocuments(), PayrollInput.countDocuments(), PayrollConfig.findOne({ organizationId: orgId }).lean()]);
    assert.deepEqual(before.slice(0, 3), after.slice(0, 3)); assert.deepEqual(before[3].prorationMethod, after[3].prorationMethod);
  });
  test('unauthenticated requests are refused', async () => {
    assert.equal((await request(app).get(`${PR}/dashboard`)).status, 401);
  });
  test('a Super Admin working in Employee Mode has no payroll rights', async () => {
    const s = await as('admin@demohrms.com');
    assert.ok(ok(await s.get('/api/auth/me')).permissions.includes('payrollManage'));
    assert.ok(!ok(await hrAdmin.get('/api/auth/me')).permissions.some((p) => p.startsWith('payroll')));
    ok(await s.put('/api/auth/mode').send({ mode: 'employee' }));
    assert.equal((await s.get(`${PR}/dashboard`)).status, 403);
    assert.equal((await s.post(`${PR}/periods/${period.id}/process`).send({})).status, 403);
  });
});

describe('multi-tenant isolation', () => {
  test('another organization sees none of this payroll and cannot reach it by id', async () => {
    assert.equal(ok(await acme.get(`${PR}/periods`)).total, 0);
    assert.equal((await acme.get(`${PR}/periods/${period.id}`)).status, 404);
    for (const [m, p, b] of [['get', `/periods/${period.id}/records`], ['get', `/periods/${period.id}/records/${emp.RLC0005._id}`], ['post', `/periods/${period.id}/process`, {}], ['post', `/periods/${period.id}/reopen`, { reason: 'cross tenant' }],
      ['post', `/periods/${period.id}/inputs`, { employeeId: emp.RLC0005._id, type: 'bonus', amount: 1 }], ['get', `/periods/${period.id}/exceptions`], ['get', `/reports/register?periodId=${period.id}`], ['get', `/periods/${period.id}/eligibility`], ['put', `/employees/${emp.RLC0005._id}/eligibility`, { eligible: false, reason: 'cross tenant' }]]) {
      assert.equal((await acme[m](PR + p).send(b)).status, 404, `${m} ${p}`);
    }
    assert.equal(ok(await acme.get(`${PR}/history`)).total, 0);
    assert.equal(ok(await acme.get(`${PR}/dashboard`)).period, null);
    // the same month is free in another organization
    ok(await acme.post(`${PR}/periods`).send(APRIL), 201);
    assert.equal((await PayrollPeriod.find({ payrollMonth: '2026-04' })).length, 2);
    // and the first organization's payroll is untouched
    assert.equal((await PayrollRecord.countDocuments({ organizationId: orgId, payrollPeriodId: period.id })), 9);
    void Master; void PayrollConfig;
  });
});
