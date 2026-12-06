// Payroll Phase 3: payroll operations. Joiner, leaver, mid-month revision, LOP review and override, component-linked bonus / incentive,
// arrears (manual and calculated from a back-dated revision), recoveries, manual adjustments, recalculation with history, exceptions
// (resolve / dismiss / history), comparison, finalization and locking, reopening, the Failed status, RBAC and organization isolation.
// Runs against the throwaway hrms_test database. Every salary figure is test data created through the API.
process.env.NODE_ENV = 'test';
require('dotenv').config({ quiet: true });
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const seed = require('../seed');
const app = require('../app');
const P = require('../payroll');
const { Organization, User, Employee, Attendance, Separation, AuditLog, CtcComponent, CtcAssignment, PayrollPeriod, PayrollRecord, PayrollInput, PayrollException, PayrollArrear, PayrollRecovery, PayrollCalculationHistory } = require('../models');

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const ok = (r, s = 200) => { assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
const as = async (email, host, pw = PW) => { const a = request.agent(app); if (host) a.set('Host', host); ok(await a.post('/api/auth/login').send({ email, password: pw })); return a; };
const CT = '/api/compensation', PR = '/api/payroll';
const MAY = { payrollMonth: '2026-05', startDate: '2026-05-01', endDate: '2026-05-31', cutoffDate: '2026-05-25', paymentDate: '2026-06-01' };
const JUNE = { payrollMonth: '2026-06', startDate: '2026-06-01', endDate: '2026-06-30', cutoffDate: '2026-06-25', paymentDate: '2026-07-01' };
const JULY = { payrollMonth: '2026-07', startDate: '2026-07-01', endDate: '2026-07-31', cutoffDate: '2026-07-25', paymentDate: '2026-08-01' };
let sa, hrAdmin, manager, employee, acme, orgId, may, june;
const E = {};
const dates = (from, to) => { const out = []; for (let d = Date.parse(from); d <= Date.parse(to); d += 864e5) out.push(new Date(d)); return out; };
const present = (e, from, to, over = {}) => Attendance.insertMany(dates(from, to).map((date) => ({ organizationId: orgId, employee: e._id, date, status: over[date.toISOString().slice(0, 10)] || 'present' })));
const rec = async (k, p = june) => ok(await sa.get(`${PR}/periods/${p.id}/records/${E[k]._id}`));
const recalc = async (reason) => ok(await sa.post(`${PR}/periods/${june.id}/recalculate`).send({ reason }));
const excOf = async (k, q = '') => ok(await sa.get(`${PR}/periods/${june.id}/exceptions?employeeId=${E[k]._id}${q}`)).items;
const input = (k, o) => sa.post(`${PR}/periods/${june.id}/inputs`).send({ employeeId: E[k]._id, ...o });

before(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test' });
  await seed({ reset: true });
  await Promise.all([CtcComponent.init(), PayrollPeriod.init(), PayrollRecord.init()]);
  [sa, hrAdmin, manager, employee] = await Promise.all(['admin', 'hr', 'manager', 'employee'].map((n) => as(`${n}@demohrms.com`)));
  orgId = (await Organization.findOne({ code: 'RLC' }))._id;
  const other = await Organization.create({ name: 'Acme', code: 'ACM', subdomain: 'acme' });
  await User.create({ organizationId: other._id, email: 'sa@acme.test', name: 'Acme SA', role: 'super_admin', passwordHash: await bcrypt.hash('Acme@12345', 4) });
  acme = await as('sa@acme.test', 'acme.hrms.theroylegalconsultant.com', 'Acme@12345');

  // salary structure (test data): BASIC + HRA (40% of BASIC), PF 12% / 12% on BASIC with no ceiling,
  // an annual Performance Bonus worked out by formula (BASIC x 0.5 per payment) and a manual one-time Sales Incentive
  const comp = (o) => ({ effectiveFrom: '2026-01-01', status: 'active', frequency: 'monthly', type: 'earning', calculationType: 'fixed', amount: 0, ...o });
  for (const c of [
    comp({ name: 'Basic', code: 'BASIC', amount: 30000, basicWage: true, displayOrder: 1 }),
    comp({ name: 'HRA', code: 'HRA', calculationType: 'percentage', percentage: 40, percentOf: 'BASIC', displayOrder: 2 }),
    comp({ name: 'Performance Bonus', code: 'PBONUS', category: 'bonus', frequency: 'annual', calculationType: 'formula', formula: 'BASIC * 0.5', displayOrder: 3 }),
    comp({ name: 'Sales Incentive', code: 'SINC', category: 'incentive', frequency: 'one_time', calculationType: 'manual', displayOrder: 4 }),
    comp({ name: 'PF Employee', code: 'PFEE', type: 'deduction', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employee' }, displayOrder: 5 }),
    comp({ name: 'PF Employer', code: 'PFER', type: 'employer_contribution', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employer' }, displayOrder: 6 }),
  ]) ok(await sa.post(`${CT}/ctc-components`).send(c), 201);
  ok(await sa.post(`${CT}/pf-configs`).send({ employeeRate: 12, employerRate: 12, applicableComponents: ['BASIC'], effectiveFrom: '2026-01-01', status: 'active' }), 201);

  await Employee.updateMany({ organizationId: orgId }, { payrollEligible: false }); // only the people below are on these payrolls
  const tmpl = await Employee.findOne({ organizationId: orgId, employeeId: 'RLC0004' });
  const mk = (n, code, doj) => Employee.create({ organizationId: orgId, employeeId: code, firstName: n, lastName: 'Ops', officialEmail: `${n.toLowerCase()}@ops.test`, departmentId: tmpl.departmentId, designationId: tmpl.designationId, locationId: tmpl.locationId, currentState: 'West Bengal', dateOfJoining: new Date(doj) });
  E.steady = await mk('Steady', 'OPS001', '2025-01-01');
  E.joiner = await mk('Joiner', 'OPS002', '2026-06-11');
  E.leaver = await mk('Leaver', 'OPS003', '2025-01-01');
  E.revised = await mk('Revised', 'OPS004', '2025-01-01');
  E.lop = await mk('Lopper', 'OPS005', '2025-01-01');
  E.retro = await mk('Retro', 'OPS006', '2025-01-01');
  const assign = (k, from, BASIC) => sa.post(`${CT}/assignments`).send({ employeeId: E[k]._id, effectiveFrom: from, state: 'West Bengal', ...(BASIC && { inputs: { BASIC } }) });
  for (const k of ['steady', 'leaver', 'revised', 'lop']) ok(await assign(k, '2026-01-01'), 201);
  ok(await assign('joiner', '2026-06-11'), 201);
  ok(await assign('revised', '2026-06-16', 40000), 201);
  ok(await assign('retro', '2026-01-01', 20000), 201);
  await Separation.create({ organizationId: orgId, employee: E.leaver._id, type: 'resignation', reason: 'test', requestedLwd: new Date('2026-06-20'), lastWorkingDay: new Date('2026-06-20'), status: 'completed' });
  await Employee.updateOne({ _id: E.leaver._id }, { employmentStatus: 'resigned' });

  for (const k of ['steady', 'leaver', 'revised', 'lop', 'retro']) await present(E[k], '2026-05-01', '2026-05-31');
  for (const k of ['steady', 'revised', 'retro']) await present(E[k], '2026-06-01', '2026-06-30');
  await present(E.joiner, '2026-06-11', '2026-06-30');
  await present(E.leaver, '2026-06-01', '2026-06-20');
  await present(E.lop, '2026-06-01', '2026-06-30', { '2026-06-02': 'absent', '2026-06-03': 'absent', '2026-06-04': 'absent' });
}, { timeout: 180000 });
after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

describe('May payroll (the previous period) and recoveries', () => {
  test('a recurring loan recovery is set up and deducted, and finalization records it as recovered', async () => {
    assert.equal((await sa.post(`${PR}/recoveries`).send({ employeeId: E.leaver._id, recoveryType: 'loan', mode: 'recurring', startMonth: '2026-05', installmentAmount: 2000 })).status, 400); // total or end month, and a reason
    const r = ok(await sa.post(`${PR}/recoveries`).send({ employeeId: E.leaver._id, recoveryType: 'loan', mode: 'recurring', startMonth: '2026-05', installmentAmount: 2000, totalAmount: 20000, reason: 'Medical loan', remarks: '10 installments' }), 201);
    assert.equal(r.balance.remaining, 20000); assert.equal(r.status, 'active');
    may = ok(await sa.post(`${PR}/periods`).send(MAY), 201);
    may = ok(await sa.post(`${PR}/periods/${may.id}/process`).send({}));
    assert.equal(may.status, 'calculated'); assert.equal(may.summary.records, 5);
    const l = await rec('leaver', may);
    assert.equal(l.recoveryLines[0].amount, 2000); assert.equal(l.deductionsDetail.recoveries, 2000); assert.equal(l.netPay, 42000 - 3600 - 2000);
    for (const a of ['review', 'approve', 'finalize']) ok(await sa.post(`${PR}/periods/${may.id}/${a}`).send({}));
    const after = ok(await sa.get(`${PR}/recoveries?employeeId=${E.leaver._id}`)).items[0];
    assert.equal(after.balance.recovered, 2000); assert.equal(after.balance.remaining, 18000); assert.equal(after.applied[0].finalized, true);
    // a revision entered after May was finalized, back-dated into May (the arrears case)
    ok(await sa.post(`${CT}/assignments`).send({ employeeId: E.retro._id, effectiveFrom: '2026-05-01', state: 'West Bengal', inputs: { BASIC: 25000 } }), 201);
  });
  test('a recovery cannot start in a finalized month; a one-time advance is added and changed with a reason', async () => {
    assert.equal((await sa.post(`${PR}/recoveries`).send({ employeeId: E.steady._id, recoveryType: 'advance', mode: 'one_time', startMonth: '2026-05', installmentAmount: 5000, reason: 'Festival advance' })).status, 400);
    E.advance = ok(await sa.post(`${PR}/recoveries`).send({ employeeId: E.steady._id, recoveryType: 'advance', mode: 'one_time', startMonth: '2026-06', installmentAmount: 5000, reason: 'Festival advance' }), 201);
    assert.equal(E.advance.totalAmount, 5000);
    assert.equal((await sa.put(`${PR}/recoveries/${E.advance.id}`).send({ installmentAmount: 4000 })).status, 400); // reason required
    const c = ok(await sa.put(`${PR}/recoveries/${E.advance.id}`).send({ installmentAmount: 4000, reason: 'Part repaid in cash' }));
    assert.equal(c.installmentAmount, 4000); assert.equal(c.totalAmount, 4000); assert.equal(c.history.length, 2);
  });
});

describe('status flow', () => {
  test('June opens as Draft; invalid moves are refused on the server', async () => {
    june = ok(await sa.post(`${PR}/periods`).send(JUNE), 201);
    assert.deepEqual(june.allowedActions.sort(), ['cancel', 'process']);
    for (const a of ['review', 'approve', 'finalize', 'lock', 'reopen', 'return', 'recalculate']) assert.equal((await sa.post(`${PR}/periods/${june.id}/${a}`).send({ reason: 'trying it out' })).status, 409, a);
    assert.equal((await sa.post(`${PR}/periods/${may.id}/approve`).send({})).status, 409); // finalized
    assert.equal((await sa.post(`${PR}/periods/${may.id}/cancel`).send({ reason: 'too late' })).status, 409); // only before finalization
  });
});

describe('payroll inputs', () => {
  test('system inputs are loaded from attendance, leave, joining, exit and revisions, and are read-only', async () => {
    const out = ok(await sa.post(`${PR}/periods/${june.id}/load-inputs`).send({}));
    assert.equal(out.eligible, 6); assert.ok(out.systemInputs >= 18);
    const sys = ok(await sa.get(`${PR}/periods/${june.id}/inputs?source=system`)).items;
    assert.ok(sys.every((i) => i.source === 'system'));
    const t = (k, type) => sys.find((i) => String(i.employeeId) === String(E[k]._id) && i.type === type);
    assert.equal(t('joiner', 'joiner').amount, 20); assert.equal(t('joiner', 'joiner').effectiveDate, '2026-06-11');
    assert.equal(t('leaver', 'exit').amount, 20); assert.equal(t('leaver', 'exit').effectiveDate, '2026-06-20');
    assert.equal(t('revised', 'salary_revision').effectiveDate, '2026-06-16'); assert.equal(t('revised', 'salary_revision').data.difference, 7000);
    assert.equal(t('lop', 'lop').amount, 3); assert.equal(t('lop', 'attendance').amount, 27);
    const one = t('lop', 'lop');
    assert.equal((await sa.put(`${PR}/periods/${june.id}/inputs/${one.id}`).send({ amount: 1, reason: 'edit a system input' })).status, 409);
    assert.equal((await sa.delete(`${PR}/periods/${june.id}/inputs/${one.id}`).send({ reason: 'remove a system input' })).status, 409);
    assert.equal((await input('steady', { type: 'attendance', amount: 30 })).status, 400);
  });
  test('manual inputs: bonus and incentive against CTC components, variable pay, reimbursement, adjustment; edited with a reason and history', async () => {
    assert.equal((await input('steady', { type: 'bonus', componentCode: 'HRAX', amount: 10 })).status, 400); // unknown component
    assert.equal((await input('steady', { type: 'reimbursement', componentCode: 'BASIC', amount: 10 })).status, 400); // not a linkable type
    const b = ok(await input('steady', { type: 'bonus', componentCode: 'PBONUS', useComponentAmount: true, remarks: 'Annual performance bonus', effectiveDate: '2026-06-30' }), 201);
    assert.equal(b.componentCode, 'PBONUS'); assert.equal(b.useComponentAmount, true); assert.equal(b.source, 'manual'); assert.equal(b.effectiveDate, '2026-06-30'); assert.equal(b.remarks, 'Annual performance bonus');
    ok(await input('steady', { type: 'incentive', componentCode: 'SINC', amount: 3000 }), 201);
    const v = ok(await input('steady', { type: 'variable_pay', amount: 1500 }), 201);
    ok(await input('steady', { type: 'reimbursement', amount: 1000 }), 201);
    ok(await input('steady', { type: 'manual_adjustment', amount: -500, reason: 'Excess allowance in May' }), 201);
    E.dup1 = ok(await input('steady', { type: 'other_earning', amount: 100 }), 201);
    ok(await input('steady', { type: 'other_earning', amount: 100 }), 201); // entered twice
    assert.equal((await sa.put(`${PR}/periods/${june.id}/inputs/${v.id}`).send({ amount: 2000 })).status, 400); // a change needs a reason
    const c = ok(await sa.put(`${PR}/periods/${june.id}/inputs/${v.id}`).send({ amount: 2000, reason: 'Corrected variable pay' }));
    assert.equal(c.amount, 2000); assert.equal(c.history.length, 1); assert.equal(c.history[0].amount, 1500); assert.equal(c.updatedByName, 'Rajesh Iyer');
    const s = ok(await sa.get(`${PR}/periods/${june.id}/inputs/summary`));
    assert.ok(s.manualCount >= 7 && s.systemCount >= 18);
    assert.ok(s.inputs.some((i) => i.type === 'bonus' && i.source === 'manual'));
  });
  test('a manual arrear needs its component, period and reason', async () => {
    assert.equal((await sa.post(`${PR}/periods/${june.id}/arrears`).send({ employeeId: E.steady._id, arrearType: 'allowance', componentCode: 'HRA', amount: 1000, reason: 'HRA revision for April' })).status, 400); // effective month missing
    assert.equal((await sa.post(`${PR}/periods/${june.id}/arrears`).send({ employeeId: E.steady._id, arrearType: 'allowance', componentCode: 'HRA', amount: 1000, effectiveFrom: '2026-08', reason: 'future' })).status, 400);
    E.arrear = ok(await sa.post(`${PR}/periods/${june.id}/arrears`).send({ employeeId: E.steady._id, arrearType: 'allowance', componentCode: 'HRA', amount: 1000, effectiveFrom: '2026-04', reason: 'HRA revision for April' }), 201);
    assert.equal(E.arrear.status, 'pending'); assert.equal(E.arrear.effectiveTo, '2026-04'); assert.equal(E.arrear.source, 'manual');
  });
});

describe('processing June', () => {
  test('process: every eligible employee is calculated with the existing engines', async () => {
    june = ok(await sa.post(`${PR}/periods/${june.id}/process`).send({}));
    assert.equal(june.status, 'calculated'); assert.equal(june.summary.records, 6);
  });
  test('steady employee: component bonus from the formula, incentive, variable pay, arrear, recovery, adjustment', async () => {
    const r = await rec('steady');
    assert.equal(r.earnings.bonus, 15000); // BASIC x 0.5, from the component's formula
    assert.equal(r.inputs.find((i) => i.type === 'bonus').fromComponent, true);
    assert.equal(r.earnings.incentive, 3000); assert.equal(r.earnings.variable, 2000); assert.equal(r.earnings.otherEarnings, 200);
    assert.equal(r.grossEarnings, 62200); assert.equal(r.arrears, 1000); assert.equal(r.recoveryLines[0].amount, 4000); assert.equal(r.deductionsDetail.recoveries, 4000);
    assert.equal(r.statutoryDetail.pf.employee, 3600); // the bonus is not part of the PF wage (PF is on BASIC only)
    assert.equal(r.netPay, 62200 + 1000 + 1000 - 500 - 3600 - 4000); assert.equal(r.employerCost, 62200 + 1000 + 1000 - 500 + 3600);
    assert.equal(r.arrearLines[0].componentCode, 'HRA'); assert.equal(r.components.find((c) => c.code === 'HRA').arrear, 1000);
    assert.equal(ok(await sa.get(`${PR}/periods/${june.id}/arrears?employeeId=${E.steady._id}`)).items[0].status, 'included');
  });
  test('joiner: paid from the joining date with the configured proration', async () => {
    const r = await rec('joiner');
    assert.equal(r.joiner.joiningDate, '2026-06-11'); assert.equal(r.joiner.eligibleDays, 20); assert.equal(r.joiner.divisor, 30);
    assert.equal(r.grossEarnings, 28000); assert.equal(r.statutoryDetail.pf.employee, 2400); assert.equal(r.netPay, 25600);
  });
  test('leaver: paid to the last working day; the open loan balance is recovered as far as net pay allows', async () => {
    const r = await rec('leaver');
    assert.equal(r.leaver.lastWorkingDate, '2026-06-20'); assert.equal(r.leaver.eligibleDays, 20); assert.match(r.leaver.note, /Full and final settlement is not part/);
    assert.equal(r.grossEarnings, 28000);
    assert.equal(r.recoveryLines[0].amount, 18000); assert.equal(r.recoveryLines[0].fullBalance, true); assert.equal(r.recoveryLines[0].balanceAfter, 0);
    assert.equal(r.netPay, 28000 - 2400 - 18000);
  });
  test('mid-month revision: each structure for its own days, with the previous and new structure and the difference', async () => {
    const r = await rec('revised');
    assert.equal(r.revision.effectiveDate, '2026-06-16');
    assert.equal(r.revision.previous.monthlyGross, 42000); assert.equal(r.revision.current.monthlyGross, 56000);
    assert.deepEqual(r.revision.segments.map((s) => [s.from, s.to, s.factor]), [['2026-06-01', '2026-06-15', 0.5], ['2026-06-16', '2026-06-30', 0.5]]);
    assert.equal(r.revision.actualGross, 49000); assert.equal(r.revision.grossWithPreviousStructure, 42000); assert.equal(r.revision.difference, 7000);
    assert.deepEqual(r.revision.componentChanges.map((c) => [c.code, c.change]), [['BASIC', 10000], ['HRA', 4000]]);
    assert.equal(r.grossEarnings, 49000); assert.equal(r.statutoryDetail.pf.employee, 4200);
  });
  test('LOP: payable, paid / unpaid leave, LOP days, attendance deduction and its source', async () => {
    const r = await rec('lop');
    assert.equal(r.lop.days, 3); assert.equal(r.lop.payableDays, 27); assert.equal(r.lop.amount, 4200); assert.equal(r.lop.attendanceDeduction, 4200); assert.equal(r.lop.dataSource, 'Attendance and leave');
    assert.equal(r.lop.sources.attendanceAbsent, 3);
    const list = ok(await sa.get(`${PR}/periods/${june.id}/lop?only=lop`));
    assert.equal(list.total, 1); assert.equal(list.items[0].lopDays, 3); assert.equal(list.items[0].payableDays, 27); assert.equal(list.editable, true);
  });
  test('a back-dated revision into a finalized month is raised as a salary revision conflict', async () => {
    const x = (await excOf('retro')).find((e) => e.code === 'salary_revision_conflict');
    assert.ok(x); assert.match(x.message, /2026-05/); assert.equal(x.severity, 'warning');
  });
  test('duplicate inputs are raised', async () => {
    assert.ok((await excOf('steady')).some((x) => x.code === 'duplicate_input'));
  });
});

describe('LOP override', () => {
  test('Super Admin corrects LOP with a reason; it is audited and recalculation applies it; removing it restores the attendance figure', async () => {
    assert.equal((await sa.put(`${PR}/periods/${june.id}/lop/${E.lop._id}`).send({ days: 1 })).status, 400);
    assert.equal((await sa.put(`${PR}/periods/${june.id}/lop/${E.lop._id}`).send({ days: 1.3, reason: 'Two absences were on duty' })).status, 400);
    ok(await sa.put(`${PR}/periods/${june.id}/lop/${E.lop._id}`).send({ days: 1, reason: 'Two absences were on duty' }));
    assert.equal(ok(await sa.get(`${PR}/periods/${june.id}`)).needsRecalc, true);
    await recalc('LOP corrected');
    let r = await rec('lop');
    assert.equal(r.lop.days, 1); assert.equal(r.lop.derivedDays, 3); assert.equal(r.lop.override.days, 1); assert.equal(r.lop.amount, 1400); assert.equal(r.lop.dataSource, 'Payroll override'); assert.equal(r.lop.payableDays, 29);
    assert.ok(await AuditLog.findOne({ action: 'Payroll LOP Override Added', employeeCode: 'OPS005', reason: 'Two absences were on duty' }));
    assert.equal(await Attendance.countDocuments({ organizationId: orgId, employee: E.lop._id, status: 'absent' }), 3); // attendance is never rewritten
    ok(await sa.delete(`${PR}/periods/${june.id}/lop/${E.lop._id}`).send({ reason: 'On-duty claim rejected' }));
    await recalc('LOP override withdrawn');
    r = await rec('lop');
    assert.equal(r.lop.days, 3); assert.equal(r.lop.override, null);
    assert.ok(await AuditLog.findOne({ action: 'Payroll LOP Override Removed', employeeCode: 'OPS005' }));
  });
});

describe('arrears from a back-dated revision', () => {
  test('arrears are calculated by re-running the May payroll with the revised structure; they flow into PF', async () => {
    const out = ok(await sa.post(`${PR}/periods/${june.id}/arrears/calculate`).send({ employeeId: E.retro._id }));
    assert.equal(out.created.length, 1);
    const a = out.created[0];
    assert.equal(a.source, 'system'); assert.equal(a.arrearType, 'salary'); assert.equal(a.effectiveFrom, '2026-05'); assert.equal(a.amount, 7000);
    assert.deepEqual(a.components.map((c) => [c.code, c.amount]), [['BASIC', 5000], ['HRA', 2000]]);
    assert.equal(ok(await sa.post(`${PR}/periods/${june.id}/arrears/calculate`).send({ employeeId: E.retro._id })).created.length, 0); // not twice
    await recalc('Arrears added');
    const r = await rec('retro');
    assert.equal(r.grossEarnings, 35000); assert.equal(r.arrears, 7000);
    assert.equal(r.statutoryDetail.pf.statutoryWage, 30000); assert.equal(r.statutoryDetail.pf.employee, 3600); // 12% of (25000 + 5000 BASIC arrear)
    assert.equal(r.netPay, 35000 + 7000 - 3600);
    const x = (await excOf('retro', '&status=all')).find((e) => e.code === 'salary_revision_conflict');
    assert.equal(x.status, 'cleared'); assert.ok(x.history.some((h) => /Cleared/.test(h.action)));
  });
  test('an arrear is changed and cancelled with a reason; a cancelled arrear is not paid', async () => {
    assert.equal((await sa.put(`${PR}/periods/${june.id}/arrears/${E.arrear.id}`).send({ amount: 1200 })).status, 400);
    const c = ok(await sa.put(`${PR}/periods/${june.id}/arrears/${E.arrear.id}`).send({ amount: 1200, remarks: 'Checked', reason: 'Corrected amount' }));
    assert.equal(c.amount, 1200); assert.equal(c.history.at(-1).action, 'Changed');
    ok(await sa.post(`${PR}/periods/${june.id}/arrears/${E.arrear.id}/cancel`).send({ reason: 'Paid outside payroll' }));
    assert.equal((await sa.put(`${PR}/periods/${june.id}/arrears/${E.arrear.id}`).send({ amount: 5, reason: 'after cancel' })).status, 409);
  });
});

describe('exceptions', () => {
  test('a non-dismissible exception cannot be dismissed; resolving one requires a recalculation, which confirms or reopens it', async () => {
    const fake = await PayrollException.create({ organizationId: orgId, payrollPeriodId: june.id, employeeId: E.steady._id, employeeCode: 'OPS001', employeeName: 'Steady Ops', code: 'duplicate_record', severity: 'error', message: 'Test duplicate', history: [] });
    const d = await sa.post(`${PR}/periods/${june.id}/exceptions/${fake._id}/dismiss`).send({ reason: 'Not a real duplicate' });
    assert.equal(d.status, 409); assert.match(d.body.error, /cannot be dismissed/);
    assert.equal(ok(await sa.get(`${PR}/periods/${june.id}/exceptions/${fake._id}`)).dismissible, false);
    const dup = (await excOf('steady')).find((x) => x.code === 'duplicate_input');
    assert.equal((await sa.post(`${PR}/periods/${june.id}/exceptions/${dup.id}/resolve`).send({})).status, 400); // a note is required
    ok(await sa.post(`${PR}/periods/${june.id}/exceptions/${dup.id}/resolve`).send({ reason: 'Removing the second entry' }));
    assert.equal(ok(await sa.get(`${PR}/periods/${june.id}`)).needsRecalc, true);
    assert.equal((await sa.post(`${PR}/periods/${june.id}/review`).send({})).status, 409); // recalculate first
    await recalc('Check resolution');
    let x = ok(await sa.get(`${PR}/periods/${june.id}/exceptions/${dup.id}`));
    assert.equal(x.status, 'open'); assert.match(x.history.at(-1).action, /Raised again/); // not actually fixed yet
    ok(await sa.delete(`${PR}/periods/${june.id}/inputs/${E.dup1.id}`).send({ reason: 'Entered twice' }));
    ok(await sa.post(`${PR}/periods/${june.id}/exceptions/${dup.id}/resolve`).send({ reason: 'Second entry removed' }));
    await recalc('Duplicate removed');
    x = ok(await sa.get(`${PR}/periods/${june.id}/exceptions/${dup.id}`));
    assert.equal(x.status, 'cleared'); assert.match(x.history.at(-1).action, /Confirmed by recalculation/);
    assert.deepEqual(x.history.map((h) => h.action.split(':')[0]), ['Raised', 'Marked resolved', 'Raised again', 'Marked resolved', 'Confirmed by recalculation']);
    assert.equal(ok(await sa.get(`${PR}/periods/${june.id}/exceptions/${fake._id}`)).status, 'cleared'); // not raised by the calculation
    assert.ok(!(await excOf('steady')).some((y) => y.status === 'cleared')); // cleared ones are history, listed on request
    assert.ok((await excOf('steady', '&status=all')).some((y) => y.status === 'cleared'));
  });
  test('the final steady figures after the corrections', async () => {
    const r = await rec('steady');
    assert.equal(r.grossEarnings, 62100); assert.equal(r.arrears, 0); assert.equal(r.netPay, 62100 + 1000 - 500 - 3600 - 4000);
  });
});

describe('recalculation history', () => {
  test('every calculation is kept in full; the live record carries the latest', async () => {
    const r = await rec('steady');
    assert.ok(r.calcVersion >= 6);
    assert.equal(await PayrollCalculationHistory.countDocuments({ organizationId: orgId, payrollPeriodId: june.id, employeeId: E.steady._id }), r.calcVersion);
    const h = ok(await sa.get(`${PR}/periods/${june.id}/records/${E.steady._id}/history`)).items;
    assert.equal(h.length, r.calcVersion); assert.equal(h[0].version, r.calcVersion); assert.equal(h[0].netPay, r.netPay); assert.equal(h.at(-1).version, 1);
    const v1 = ok(await sa.get(`${PR}/periods/${june.id}/records/${E.steady._id}/history/1`));
    assert.equal(v1.record.grossEarnings, 62200); assert.equal(v1.record.arrears, 1000); // what the first calculation said, unchanged
    assert.equal((await sa.get(`${PR}/periods/${june.id}/records/${E.steady._id}/history/999`)).status, 404);
  });
});

describe('comparison and drill-down', () => {
  test('current vs previous period with reasons the system can identify', async () => {
    const c = ok(await sa.get(`${PR}/periods/${june.id}/comparison?limit=50`));
    assert.equal(c.previous.payrollMonth, '2026-05');
    assert.deepEqual(c.metrics.map((m) => m.key), ['gross', 'variable', 'deductions', 'statutory', 'netPay', 'employerContributions', 'employerCost']);
    const by = Object.fromEntries(c.items.map((i) => [i.code, i]));
    assert.equal(by.OPS002.state, 'new'); assert.match(by.OPS002.reasons.join(), /Joined on 2026-06-11/);
    assert.match(by.OPS004.reasons.join(), /Salary revision effective 2026-06-16/);
    assert.match(by.OPS003.reasons.join(), /Exit on 2026-06-20/); assert.match(by.OPS003.reasons.join(), /Recovery changed from 2000 to 18000/);
    assert.match(by.OPS005.reasons.join(), /LOP changed from 0 to 3/);
    assert.match(by.OPS006.reasons.join(), /Arrears of 7000/);
    const s = by.OPS001.reasons.join();
    for (const re of [/Bonus changed/, /Incentive changed/, /Variable pay changed/, /Recovery changed/, /Manual adjustment/]) assert.match(s, re);
    assert.equal(by.OPS001.cells.gross.previous, 42000); assert.equal(by.OPS001.cells.gross.current, 62100); assert.equal(by.OPS001.cells.gross.significant, true);
    assert.equal(by.OPS001.cells.variable.current, 20000);
    assert.equal(c.totals.gross.previous, 42000 * 4 + 28000); // the retro employee was on BASIC 20000 in May
    assert.ok(c.significantCount >= 5);
    assert.ok(ok(await sa.get(`${PR}/periods/${june.id}/comparison?significant=true`)).items.every((i) => i.significant));
  });
  test('the drill-down traces net pay to its inputs', async () => {
    const r = await rec('revised');
    for (const k of ['components', 'attendance', 'leave', 'lop', 'earnings', 'deductionsDetail', 'employerContributionsDetail', 'inputs', 'systemInputs', 'exceptions', 'revision', 'arrearLines', 'recoveryLines', 'calcHistory', 'structure', 'proration']) assert.ok(k in r, k);
    assert.ok(r.systemInputs.some((i) => i.type === 'salary_revision'));
    assert.equal(r.comparison.previous.payrollMonth, '2026-05'); assert.equal(r.comparison.item.cells.gross.change, 7000);
    assert.match(r.result.formula, /Net pay =/); assert.match(r.result.costFormula, /Employer cost =/);
    assert.equal(r.result.employeeStatutory, 4200);
    assert.equal(r.result.grossEarnings - r.result.lop + r.result.reimbursements + r.result.arrears + r.result.adjustments - r.result.deductions, r.result.netPay);
  });
});

describe('finalization, locking and reopening', () => {
  test('approval can be returned to review; finalize marks arrears paid and recoveries recovered', async () => {
    ok(await sa.post(`${PR}/periods/${june.id}/review`).send({}));
    ok(await sa.post(`${PR}/periods/${june.id}/approve`).send({}));
    assert.equal((await sa.post(`${PR}/periods/${june.id}/return`).send({})).status, 400); // reason
    assert.equal(ok(await sa.post(`${PR}/periods/${june.id}/return`).send({ reason: 'One more check' })).status, 'under_review');
    ok(await sa.post(`${PR}/periods/${june.id}/approve`).send({}));
    const p = ok(await sa.post(`${PR}/periods/${june.id}/finalize`).send({}));
    assert.equal(p.status, 'finalized'); assert.equal(p.readOnly, true); assert.deepEqual(p.allowedActions.sort(), ['lock', 'reopen']);
    assert.equal(await PayrollRecord.countDocuments({ payrollPeriodId: june.id, finalized: false }), 0);
    assert.equal((await PayrollArrear.findOne({ payrollPeriodId: june.id, source: 'system' })).status, 'paid');
    const loan = await PayrollRecovery.findOne({ employeeId: E.leaver._id });
    assert.equal(loan.status, 'completed'); assert.ok(loan.applied.every((a) => a.finalized));
    assert.equal((await PayrollRecovery.findById(E.advance.id)).status, 'completed');
  });
  test('a finalized payroll is read-only: inputs, arrears, LOP, exceptions, attendance and salary changes cannot alter it', async () => {
    const before = await rec('lop');
    const anInput = await PayrollInput.findOne({ payrollPeriodId: june.id, source: 'manual', voided: { $ne: true } });
    const x = await PayrollException.findOne({ payrollPeriodId: june.id, status: 'open' });
    for (const [m, path, body] of [['post', '/inputs', { employeeId: E.lop._id, type: 'bonus', amount: 10 }], ['put', `/inputs/${anInput._id}`, { amount: 5, reason: 'after finalization' }], ['delete', `/inputs/${anInput._id}`, { reason: 'after finalization' }],
      ['post', '/arrears', { employeeId: E.lop._id, arrearType: 'other', amount: 10, effectiveFrom: '2026-06', reason: 'after finalization' }], ['put', `/lop/${E.lop._id}`, { days: 0, reason: 'after finalization' }], ['post', '/arrears/calculate', { employeeId: E.retro._id }]]) {
      assert.equal((await sa[m](`${PR}/periods/${june.id}${path}`).send(body)).status, 423, `${m} ${path}`);
    }
    if (x) assert.equal((await sa.post(`${PR}/periods/${june.id}/exceptions/${x._id}/resolve`).send({ reason: 'after finalization' })).status, 423);
    for (const a of ['process', 'recalculate', 'review', 'approve', 'finalize', 'cancel']) assert.equal((await sa.post(`${PR}/periods/${june.id}/${a}`).send({ reason: 'after finalization' })).status, 409, a);
    await Attendance.updateOne({ organizationId: orgId, employee: E.lop._id, date: new Date('2026-06-10') }, { status: 'absent' });
    const extra = await CtcAssignment.create({ organizationId: orgId, employeeId: E.lop._id, employeeCode: 'OPS005', effectiveFrom: new Date('2026-06-20'), inputs: { BASIC: 90000 }, context: { state: 'West Bengal' }, snapshot: {} });
    assert.equal((await rec('lop')).netPay, before.netPay);
    const doc = await PayrollRecord.findOne({ payrollPeriodId: june.id, employeeId: E.lop._id });
    doc.netPay = 1; await assert.rejects(doc.save(), /read-only/);
    await Attendance.updateOne({ organizationId: orgId, employee: E.lop._id, date: new Date('2026-06-10') }, { status: 'present' });
    await CtcAssignment.deleteOne({ _id: extra._id });
  });
  test('lock; a locked payroll stays read-only and reopening needs a reason', async () => {
    const p = ok(await sa.post(`${PR}/periods/${june.id}/lock`).send({}));
    assert.equal(p.status, 'locked'); assert.deepEqual(p.allowedActions, ['reopen']);
    assert.equal((await input('steady', { type: 'bonus', amount: 10 })).status, 423);
    assert.equal((await sa.post(`${PR}/periods/${june.id}/lock`).send({})).status, 409);
    assert.equal((await sa.post(`${PR}/periods/${june.id}/reopen`).send({ reason: 'x' })).status, 400);
  });
  test('reopening records who, when, why, the previous status and totals, and every change made until it is finalized again', async () => {
    const before = ok(await sa.get(`${PR}/periods/${june.id}`));
    const p = ok(await sa.post(`${PR}/periods/${june.id}/reopen`).send({ reason: 'Late incentive for one employee' }));
    assert.equal(p.status, 'under_review'); assert.equal(p.reopenActive, true);
    const r0 = p.reopened[0];
    assert.equal(r0.byName, 'Rajesh Iyer'); assert.equal(r0.reason, 'Late incentive for one employee'); assert.equal(r0.previousStatus, 'locked'); assert.ok(r0.at); assert.equal(r0.previousSummary.netPay, before.summary.netPay);
    assert.equal((await PayrollArrear.findOne({ payrollPeriodId: june.id, source: 'system' })).status, 'included');
    assert.equal((await PayrollRecovery.findOne({ employeeId: E.leaver._id })).status, 'active');
    ok(await input('joiner', { type: 'incentive', amount: 1000, remarks: 'Referral' }), 201);
    await recalc('After reopening');
    for (const a of ['review', 'approve']) ok(await sa.post(`${PR}/periods/${june.id}/${a}`).send({}));
    const f = ok(await sa.post(`${PR}/periods/${june.id}/finalize`).send({}));
    assert.equal(f.status, 'finalized'); assert.equal(f.reopenActive, false);
    const r1 = f.reopened[0];
    assert.ok(r1.refinalizedAt); assert.equal(r1.finalSummary.netPay, r0.previousSummary.netPay + 1000);
    const acts = r1.changes.map((c) => c.action);
    for (const a of ['Payroll Input Added', 'Payroll Recalculated', 'Payroll Sent For Review', 'Payroll Approved', 'Payroll Finalized']) assert.ok(acts.includes(a), a);
    assert.equal(r1.changes.find((c) => c.action === 'Payroll Input Added').employeeCode, 'OPS002');
    assert.equal((await PayrollRecovery.findOne({ employeeId: E.leaver._id })).status, 'completed');
  });
});

describe('failure and cancellation', () => {
  test('a run that does not complete leaves the period Failed; it can be processed again or cancelled with a reason', async () => {
    const july = ok(await sa.post(`${PR}/periods`).send(JULY), 201);
    const orig = P.processPeriod;
    P.processPeriod = async () => { throw new Error('database went away'); };
    try { assert.equal((await sa.post(`${PR}/periods/${july.id}/process`).send({})).status, 500); } finally { P.processPeriod = orig; }
    let p = ok(await sa.get(`${PR}/periods/${july.id}`));
    assert.equal(p.status, 'failed'); assert.ok(p.lastError); assert.doesNotMatch(p.lastError, /database went away/); assert.deepEqual(p.allowedActions.sort(), ['cancel', 'process']);
    p = ok(await sa.post(`${PR}/periods/${july.id}/process`).send({}));
    assert.equal(p.status, 'calculated');
    assert.ok(await PayrollRecovery.exists({ 'applied.payrollPeriodId': july.id }) === null); // nothing open to recover in July
    assert.equal((await sa.post(`${PR}/periods/${july.id}/cancel`).send({})).status, 400); // a calculated payroll needs a reason
    assert.equal(ok(await sa.post(`${PR}/periods/${july.id}/cancel`).send({ reason: 'Duplicate run' })).status, 'cancelled');
    assert.ok(await AuditLog.findOne({ action: 'Payroll Processing Failed', payrollMonth: '2026-07' }));
  });
});

describe('audit', () => {
  test('every Phase 3 operation is audited, with no amounts or identity numbers', async () => {
    const actions = await AuditLog.distinct('action', { organizationId: orgId });
    for (const a of ['Payroll Inputs Loaded', 'Payroll Input Added', 'Payroll Input Changed', 'Payroll Input Removed', 'Payroll Manual Adjustment Added', 'Payroll LOP Override Added', 'Payroll LOP Override Removed', 'Payroll Arrear Added', 'Payroll Arrear Changed', 'Payroll Arrear Cancelled', 'Payroll Arrears Calculated',
      'Payroll Recovery Added', 'Payroll Recovery Changed', 'Payroll Exception Resolved', 'Payroll Processed', 'Payroll Recalculated', 'Payroll Returned To Review', 'Payroll Approved', 'Payroll Finalized', 'Payroll Locked', 'Payroll Reopened', 'Payroll Processing Failed', 'Payroll Cancelled']) assert.ok(actions.includes(a), a);
    const logs = await AuditLog.find({ organizationId: orgId, action: /^Payroll (Arrear|Recovery|Input|LOP|Manual)/ }).lean();
    for (const l of logs) { assert.doesNotMatch(String(l.detail || ''), /\d{3,}/, l.action); assert.doesNotMatch(JSON.stringify(l), /pan|aadhaar/i, l.action); }
    assert.match((await AuditLog.findOne({ action: 'Payroll Reopened' })).detail, /Previous status: locked/);
  });
});

describe('RBAC: only the Super Admin runs payroll operations', () => {
  test('HR Admin, Manager and Employee are refused on every Phase 3 API, and nothing changes', async () => {
    const id = june.id, e = String(E.steady._id), rid = E.advance.id;
    const calls = [['post', `/periods/${id}/load-inputs`, {}], ['get', `/periods/${id}/inputs/summary`], ['put', `/periods/${id}/inputs/${e}`, { amount: 1, reason: 'because' }], ['get', `/periods/${id}/lop`], ['put', `/periods/${id}/lop/${e}`, { days: 0, reason: 'because' }], ['delete', `/periods/${id}/lop/${e}`, { reason: 'because' }],
      ['get', `/periods/${id}/arrears`], ['post', `/periods/${id}/arrears`, { employeeId: e, arrearType: 'other', amount: 1, effectiveFrom: '2026-06', reason: 'because' }], ['post', `/periods/${id}/arrears/calculate`, { employeeId: e }], ['post', `/periods/${id}/arrears/${e}/cancel`, { reason: 'because' }],
      ['get', '/recoveries'], ['post', '/recoveries', { employeeId: e, recoveryType: 'advance', mode: 'one_time', startMonth: '2026-09', installmentAmount: 1, reason: 'because' }], ['put', `/recoveries/${rid}`, { remarks: 'x', reason: 'because' }], ['post', `/recoveries/${rid}/cancel`, { reason: 'because' }],
      ['get', `/periods/${id}/comparison`], ['get', `/periods/${id}/records/${e}/history`], ['get', `/periods/${id}/records/${e}/history/1`], ['post', `/periods/${id}/exceptions/${e}/resolve`, { reason: 'because I can' }], ['post', `/periods/${id}/exceptions/${e}/dismiss`, { reason: 'because I can' }], ['get', `/periods/${id}/exceptions/${e}`],
      ['post', `/periods/${id}/lock`, {}], ['post', `/periods/${id}/return`, { reason: 'because' }], ['post', `/periods/${id}/reopen`, { reason: 'because I can' }]];
    const count = () => Promise.all([PayrollInput.countDocuments(), PayrollArrear.countDocuments(), PayrollRecovery.countDocuments(), PayrollException.countDocuments(), PayrollPeriod.findById(id).lean().then((p) => p.status)]);
    const before = await count();
    for (const [who, a] of [['hr', hrAdmin], ['manager', manager], ['employee', employee]]) for (const [m, path, body] of calls) assert.equal((await a[m](PR + path).send(body)).status, 403, `${who} ${m} ${path}`);
    assert.deepEqual(await count(), before);
    assert.equal((await request(app).get(`${PR}/recoveries`)).status, 401);
  });
  test('a Super Admin in Employee Mode has no payroll rights', async () => {
    const s = await as('admin@demohrms.com');
    ok(await s.put('/api/auth/mode').send({ mode: 'employee' }));
    assert.equal((await s.get(`${PR}/recoveries`)).status, 403);
    assert.equal((await s.post(`${PR}/periods/${june.id}/reopen`).send({ reason: 'employee mode' })).status, 403);
  });
});

describe('organization isolation', () => {
  test('another organization cannot see or reach any of this payroll data', async () => {
    const id = june.id, e = String(E.steady._id);
    assert.equal(ok(await acme.get(`${PR}/recoveries`)).total, 0);
    for (const [m, path, body] of [['get', `/periods/${id}/comparison`], ['get', `/periods/${id}/arrears`], ['get', `/periods/${id}/lop`], ['get', `/periods/${id}/inputs/summary`], ['get', `/periods/${id}/records/${e}/history`], ['post', `/periods/${id}/load-inputs`, {}],
      ['put', `/periods/${id}/lop/${e}`, { days: 0, reason: 'cross tenant' }], ['post', `/periods/${id}/lock`, {}], ['post', `/periods/${id}/reopen`, { reason: 'cross tenant' }], ['put', `/recoveries/${E.advance.id}`, { remarks: 'x', reason: 'cross tenant' }], ['post', `/recoveries/${E.advance.id}/cancel`, { reason: 'cross tenant' }]]) {
      assert.equal((await acme[m](PR + path).send(body)).status, 404, `${m} ${path}`);
    }
    // an employee of this organization cannot be given a recovery from the other one
    assert.equal((await acme.post(`${PR}/recoveries`).send({ employeeId: e, recoveryType: 'advance', mode: 'one_time', startMonth: '2026-09', installmentAmount: 1, reason: 'cross tenant' })).status, 400);
    // every document written by Phase 3 carries this organization; none reached the other one
    const acmeId = (await Organization.findOne({ code: 'ACM' }))._id;
    for (const M of [PayrollInput, PayrollArrear, PayrollRecovery, PayrollCalculationHistory, PayrollException]) {
      assert.equal(await M.countDocuments({ organizationId: { $in: [acmeId, null] } }), 0, M.modelName);
      assert.ok(await M.countDocuments({ organizationId: orgId }), M.modelName);
    }
  });
});
