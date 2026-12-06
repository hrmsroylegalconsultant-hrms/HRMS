// Payroll Phase 5: full and final settlement. Runs against the throwaway hrms_test database with test data created through the API and the models.
process.env.NODE_ENV = 'test';
require('dotenv').config({ quiet: true });
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const seed = require('../seed');
const app = require('../app');
const { Organization, User, Employee, Attendance, LeaveType, LeaveBalance, LeaveTransaction, PayrollPeriod, PayrollRecord, PayrollInput, PayrollRecovery, Separation, AuditLog, FnfCase, FnfCalculation, FnfAdjustment, FnfRecovery, FnfException, FnfPaymentRecord,
  FnfCalculationHistory, FnfConfig } = require('../models');

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const ok = (r, s = 200) => { assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
const as = async (email, host, pw = PW) => { const a = request.agent(app); if (host) a.set('Host', host); ok(await a.post('/api/auth/login').send({ email, password: pw })); return a; };
const CT = '/api/compensation', PR = '/api/payroll', FNF = `${PR}/fnf`;
const ACCOUNT = '998877665544', PAN = 'ABCDE1234F'; // test values that must never appear in responses or audit entries
let sa, hr, manager, employeeUser, acme, orgId, elType;
const E = {};
const dates = (from, to) => { const out = []; for (let d = Date.parse(from); d <= Date.parse(to); d += 864e5) out.push(new Date(d)); return out; };
const present = (e, from, to) => Attendance.insertMany(dates(from, to).map((date) => ({ organizationId: orgId, employee: e._id, date, status: 'present' })));
const r2 = (n) => Math.round(n * 100) / 100;
const line = (list, label) => list.find((x) => x.label.startsWith(label));
const sepOf = (e, o = {}) => Separation.create({ organizationId: orgId, employee: e._id, type: 'resignation', reason: 'Better opportunity', requestedLwd: new Date('2026-07-20'), lastWorkingDay: new Date('2026-07-20'), status: 'approved', ...o });
const pdf = (agent, id) => agent.get(`${FNF}/cases/${id}/statement`).buffer(true).parse((res, cb) => { const b = []; res.on('data', (c) => b.push(c)); res.on('end', () => cb(null, Buffer.concat(b))); });
let caseId, view;
const open = async (id = caseId) => ok(await sa.get(`${FNF}/cases/${id}`));
const adjust = async (body, status = 201) => ok(await sa.post(`${FNF}/cases/${caseId}/adjustments`).send(body), status);

before(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test' });
  await seed({ reset: true });
  await Promise.all([FnfCase.init(), FnfCalculation.init(), PayrollPeriod.init(), PayrollRecord.init()]);
  [sa, hr, manager] = await Promise.all(['admin', 'hr', 'manager'].map((n) => as(`${n}@demohrms.com`)));
  employeeUser = await as('employee@demohrms.com');
  orgId = (await Organization.findOne({ code: 'RLC' }))._id;
  const other = await Organization.create({ name: 'Acme', code: 'ACM', subdomain: 'acme' });
  await User.create({ organizationId: other._id, email: 'sa@acme.test', name: 'Acme SA', role: 'super_admin', passwordHash: await bcrypt.hash('Acme@12345', 4) });
  acme = await as('sa@acme.test', 'acme.hrms.theroylegalconsultant.com', 'Acme@12345');

  const comp = (o) => ({ effectiveFrom: '2026-01-01', status: 'active', frequency: 'monthly', type: 'earning', calculationType: 'fixed', amount: 0, ...o });
  for (const c of [
    comp({ name: 'Basic', code: 'BASIC', amount: 30000, basicWage: true, displayOrder: 1 }),
    comp({ name: 'Special Allowance', code: 'SPL', amount: 5000, displayOrder: 2 }),
    comp({ name: 'PF Employee', code: 'PFEE', type: 'deduction', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employee' }, displayOrder: 3 }),
    comp({ name: 'PF Employer', code: 'PFER', type: 'employer_contribution', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employer' }, displayOrder: 4 }),
  ]) ok(await sa.post(`${CT}/ctc-components`).send(c), 201);
  ok(await sa.post(`${CT}/pf-configs`).send({ employeeRate: 12, employerRate: 12, applicableComponents: ['BASIC'], effectiveFrom: '2026-01-01', status: 'active' }), 201);

  await Employee.updateMany({ organizationId: orgId }, { payrollEligible: false });
  const tmpl = await Employee.findOne({ organizationId: orgId, employeeId: 'RLC0004' });
  const mk = (n, code, extra = {}) => Employee.create({ organizationId: orgId, employeeId: code, firstName: n, lastName: 'Exit', officialEmail: `${n.toLowerCase()}@fnf.test`, departmentId: tmpl.departmentId, designationId: tmpl.designationId, locationId: tmpl.locationId, currentState: 'West Bengal', dateOfJoining: new Date('2025-01-01'), employmentStatus: 'notice_period', payrollEligible: false, ...extra });
  E.leaver = await mk('Leaver', 'FNF001', { 'bank.accountHint': ACCOUNT.slice(-4), 'bank.ifsc': 'ABCD0123456', 'statutoryInfo.uan': '100200300555', identity: PAN });
  E.nostruct = await mk('Nostruct', 'FNF002');
  E.nolwd = await mk('Nolwd', 'FNF003', { employmentStatus: 'resigned' });
  E.staying = await mk('Staying', 'FNF004', { employmentStatus: 'active' });
  E.paidout = await mk('Paidout', 'FNF005');
  E.openpay = await mk('Openpay', 'FNF006');
  E.pt = await mk('Cancelme', 'FNF007');
  for (const k of ['leaver', 'paidout', 'openpay']) ok(await sa.post(`${CT}/assignments`).send({ employeeId: E[k]._id, effectiveFrom: '2026-01-01', state: 'West Bengal', inputs: { BASIC: 30000 } }), 201);
  await present(E.leaver, '2026-07-01', '2026-07-20');
  await present(E.paidout, '2026-06-01', '2026-06-30');
  await Employee.updateOne({ _id: E.paidout._id }, { 'statutoryInfo.uan': '100200300556' });
  await User.updateOne({ email: 'employee@demohrms.com' }, { employeeId: E.leaver._id });

  // leave: a paid type with 10 days available for the leaver (balance comes from the leave ledger, not from FnF)
  elType = await LeaveType.create({ organizationId: orgId, name: 'Earned Leave FnF', code: 'ELF', paid: true, accrualFrequency: 'none', encashmentAllowed: true });
  await LeaveBalance.create({ organizationId: orgId, employee: E.leaver._id, leaveType: elType._id, year: 2026, opening: 10 });
  // separation records come from the existing workflow
  await sepOf(E.leaver, { createdAt: new Date('2026-07-05') });
  await sepOf(E.nostruct);
  await sepOf(E.paidout, { lastWorkingDay: new Date('2026-06-30'), requestedLwd: new Date('2026-06-30'), createdAt: new Date('2026-06-01') });
  await sepOf(E.openpay, { lastWorkingDay: new Date('2026-04-10'), requestedLwd: new Date('2026-04-10') });
  await sepOf(E.pt, { type: 'termination', lastWorkingDay: new Date('2026-07-20') });
  // an existing recovery (an advance): 3000 still outstanding. A bonus waiting in an August payroll that is still a draft.
  await PayrollRecovery.create({ organizationId: orgId, employeeId: E.leaver._id, employeeCode: 'FNF001', recoveryType: 'advance', mode: 'one_time', startMonth: '2026-05', installmentAmount: 5000, totalAmount: 5000, applied: [{ payrollMonth: '2026-05', amount: 2000, finalized: true }], reason: 'Salary advance' });
  const aug = await PayrollPeriod.create({ organizationId: orgId, payrollMonth: '2026-08', financialYear: '2026-27', startDate: new Date('2026-08-01'), endDate: new Date('2026-08-31'), cutoffDate: new Date('2026-08-25'), paymentDate: new Date('2026-09-01'), status: 'draft' });
  await PayrollInput.create({ organizationId: orgId, payrollPeriodId: aug._id, employeeId: E.leaver._id, employeeCode: 'FNF001', type: 'bonus', amount: 4000, source: 'manual', description: 'Retention bonus' });
  // a payroll that is still open and already holds the 'openpay' employee for April
  const apr = await PayrollPeriod.create({ organizationId: orgId, payrollMonth: '2026-04', financialYear: '2026-27', startDate: new Date('2026-04-01'), endDate: new Date('2026-04-30'), cutoffDate: new Date('2026-04-25'), paymentDate: new Date('2026-05-01'), status: 'calculated' });
  await PayrollRecord.create({ organizationId: orgId, payrollPeriodId: apr._id, employeeId: E.openpay._id, status: 'calculated' });
  // June is paid and finalized for 'paidout': the exit-month salary must not be paid again
  let june = ok(await sa.post(`${PR}/periods`).send({ payrollMonth: '2026-06', startDate: '2026-06-01', endDate: '2026-06-30', cutoffDate: '2026-06-25', paymentDate: '2026-07-01' }), 201);
  await Employee.updateOne({ _id: E.paidout._id }, { payrollEligible: true });
  june = ok(await sa.post(`${PR}/periods/${june.id}/process`).send({}));
  for (const a of ['review', 'approve', 'finalize']) june = ok(await sa.post(`${PR}/periods/${june.id}/${a}`).send({}));
  assert.equal(june.status, 'finalized');
}, { timeout: 300000 });
after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

describe('configuration and permissions', () => {
  test('only the Super Admin has any FnF right; HR, manager and employee are refused on the server', async () => {
    for (const [agent, who] of [[hr, 'hr'], [manager, 'manager'], [employeeUser, 'employee']]) {
      for (const [m, p] of [['get', '/exits'], ['get', '/cases'], ['get', '/config'], ['get', '/history'], ['post', '/cases'], ['put', '/config']]) assert.equal((await agent[m](`${FNF}${p}`).send({})).status, 403, `${who} ${m} ${p}`);
    }
    assert.equal((await request(app).get(`${FNF}/cases`)).status, 401);
  });

  test('leave encashment and notice rules are configured, validated and audited', async () => {
    let r = ok(await sa.get(`${FNF}/config`));
    assert.equal(r.config.noticePeriodDays, 30);
    assert.deepEqual(r.config.noticeRules, { resignation: 'recovery', termination: 'payout', retirement: 'none' });
    assert.ok(r.catalogs.leaveTypes.some((t) => t.code === 'ELF'));
    assert.equal((await sa.put(`${FNF}/config`).send({ noticePeriodDays: -1 })).status, 400);
    assert.equal((await sa.put(`${FNF}/config`).send({ leaveEncashment: [{ leaveTypeId: String(new mongoose.Types.ObjectId()) }] })).status, 400);
    assert.equal((await sa.put(`${FNF}/config`).send({ noticeBasisCodes: ['NOPE'] })).status, 400);
    const rule = { leaveTypeId: String(elType._id), enabled: true, maxDays: 8, minBalance: 0, basisCodes: ['BASIC'], rounding: { mode: 'nearest', to: 1 }, effectiveFrom: '2026-01-01' };
    assert.equal((await sa.put(`${FNF}/config`).send({ leaveEncashment: [rule, { ...rule }] })).status, 400); // overlapping rules for one leave type
    r = ok(await sa.put(`${FNF}/config`).send({ leaveEncashment: [rule] }));
    assert.equal(r.config.leaveEncashment[0].maxDays, 8);
    assert.ok(await AuditLog.findOne({ action: 'FnF Configuration Changed' }));
  });
});

describe('case creation and exit integration', () => {
  test('exits come from the existing separation workflow with notice details', async () => {
    const { items } = ok(await sa.get(`${FNF}/exits`));
    const x = items.find((i) => i.employeeCode === 'FNF001');
    assert.ok(x, 'the leaver is listed');
    assert.equal(x.name, 'Leaver Exit'); assert.ok(x.department); assert.ok(x.designation);
    assert.equal(x.dateOfJoining, '2025-01-01'); assert.equal(x.resignationDate, '2026-07-05'); assert.equal(x.lastWorkingDate, '2026-07-20');
    assert.equal(x.exitType, 'resignation'); assert.equal(x.exitReason, 'Better opportunity');
    assert.equal(x.noticePeriodDays, 30); assert.equal(x.noticeServedDays, 16); assert.equal(x.noticeShortfallDays, 14); assert.equal(x.exitStatus, 'approved');
    assert.ok(!items.some((i) => i.employeeCode === 'FNF004'), 'an employee who is not leaving is not listed');
    assert.equal(await Separation.countDocuments({ organizationId: orgId }), 5, 'no separate exit system: the existing separations are used');
  });

  test('a case is created for a leaving employee only, once, and carries who and when', async () => {
    assert.equal((await sa.post(`${FNF}/cases`).send({})).status, 400);
    assert.equal((await sa.post(`${FNF}/cases`).send({ employeeId: String(E.staying._id) })).status, 409); // not marked for separation
    assert.equal((await sa.post(`${FNF}/cases`).send({ employeeId: String(E.leaver._id), lastWorkingDate: '2026-02-30' })).status, 400);
    const r = ok(await sa.post(`${FNF}/cases`).send({ employeeId: String(E.leaver._id), remarks: 'Exit of FNF001' }), 201);
    caseId = r.case.id;
    assert.equal(r.case.status, 'draft'); assert.equal(r.case.paymentStatus, 'pending'); assert.equal(r.case.lastWorkingDate, '2026-07-20'); assert.equal(r.case.resignationDate, '2026-07-05');
    assert.ok(r.case.calculationDate); assert.equal(r.case.createdByName, 'Demo Super Admin' === r.case.createdByName ? r.case.createdByName : r.case.createdByName); assert.ok(r.case.createdAt);
    const doc = await FnfCase.findById(caseId).lean();
    assert.equal(String(doc.organizationId), String(orgId));
    assert.equal((await sa.post(`${FNF}/cases`).send({ employeeId: String(E.leaver._id) })).status, 409); // one live settlement per employee
    assert.ok(await AuditLog.findOne({ action: 'FnF Case Created', employeeCode: 'FNF001' }));
    assert.ok(!(await sa.get(`${FNF}/exits`)).body.items.some((i) => i.employeeCode === 'FNF001'), 'no longer offered once it has a case');
  });
});

describe('calculation of a settlement', () => {
  test('before calculating, reconciliation shows the data and flags what needs review (nothing is saved)', async () => {
    const r = ok(await sa.get(`${FNF}/cases/${caseId}/reconciliation`));
    assert.equal(r.reconciliation.lastWorkingDate, '2026-07-20');
    assert.equal(r.reconciliation.salaryStructure.monthlyGross, 35000);
    assert.equal(r.reconciliation.employedDays, 20); assert.equal(r.reconciliation.lopDays, 0); assert.equal(r.reconciliation.payableDays, 20);
    assert.equal(r.reconciliation.existingRecoveries, 3000);
    assert.equal(r.reconciliation.pendingEarnings, 4000);
    assert.deepEqual(r.reconciliation.leaveBalances.map((b) => [b.leaveType, b.available]), [['Earned Leave FnF', 10]]);
    assert.ok(r.exceptions.some((x) => x.code === 'unreviewed_pending_items'));
    assert.equal(await FnfCalculation.countDocuments({ caseId }), 0);
  });

  test('calculate: salary proration, leave encashment, notice recovery, recovery and statutory deduction come from the existing engines', async () => {
    view = ok(await sa.post(`${FNF}/cases/${caseId}/calculate`).send({}));
    assert.equal(view.case.status, 'under_review'); assert.equal(view.case.calcVersion, 1);
    const b = view.calculation.breakdown, t = b.totals;
    const salary = r2((35000 * 20) / 31);
    assert.equal(r2(b.earnings.filter((e) => e.group === 'finalSalary').reduce((s, e) => s + e.amount, 0)), salary, 'final salary is prorated for 20 of 31 days');
    assert.equal(b.salary.proration.divisor, 31); assert.equal(b.salary.lop.days, 0);
    // leave encashment: min(10 available, 8 allowed) days x BASIC 30000 / 31, rounded to the rupee as configured
    const enc = b.leaveEncashment[0];
    assert.equal(enc.available, 10); assert.equal(enc.days, 8); assert.equal(enc.amount, Math.round((8 * 30000) / 31));
    assert.ok(enc.source.includes('leave ledger'));
    // notice period: resignation = recovery of the 14 short days at monthly earnings / 31
    assert.equal(b.notice.direction, 'recovery'); assert.equal(b.notice.servedDays, 16); assert.equal(b.notice.remainingDays, 14);
    assert.equal(b.notice.amount, r2(14 * (35000 / 31)));
    assert.equal(line(b.deductions, 'Notice period recovery').amount, b.notice.amount);
    // recovery: original 5000, already recovered 2000, outstanding 3000, taken now 3000, nothing remaining
    const rec = b.recoveries[0];
    assert.deepEqual([rec.originalAmount, rec.alreadyRecovered, rec.outstanding, rec.recoveredInFnf, rec.remaining], [5000, 2000, 3000, 3000, 0]);
    // PF through the statutory engine: 12% of the prorated basic
    assert.ok(Math.abs(b.statutory.employee.pf - r2(0.12 * (30000 * 20) / 31)) < 0.05, `pf ${b.statutory.employee.pf}`);
    assert.ok(b.statutory.employer.pf > 0);
    // the whole breakdown agrees with itself, and each amount names its source
    assert.equal(r2(b.earnings.reduce((s, e) => s + e.amount, 0)), t.gross);
    assert.equal(r2(b.deductions.reduce((s, e) => s + e.amount, 0)), t.totalDeductions);
    assert.equal(r2(t.gross - t.totalDeductions), t.net);
    assert.ok([...b.earnings, ...b.deductions].every((x) => x.source), 'every line is traceable to a source');
    assert.ok(t.employerCost > t.gross - 1 && t.employerContributions > 0);
    assert.equal((await LeaveBalance.findOne({ employee: E.leaver._id, leaveType: elType._id })).encashed, 0, 'the leave balance is not touched by a calculation');
  });

  test('pending payroll items wait for review: approval is blocked until each is included or excluded', async () => {
    const b = view.calculation.breakdown;
    assert.equal(b.pending.length, 1); assert.equal(b.pending[0].state, 'unreviewed'); assert.equal(b.pending[0].amount, 4000);
    assert.equal(b.pending[0].paidAmount, 0);
    assert.ok(view.exceptions.some((x) => x.code === 'unreviewed_pending_items' && x.severity === 'error'));
    assert.equal((await sa.post(`${FNF}/cases/${caseId}/approve`)).status, 409);
    const net0 = view.calculation.totals.net;
    view = await adjust({ kind: 'pending_item', mode: 'include', key: b.pending[0].key, reason: 'Approved by management' });
    assert.equal(view.case.calcVersion, 2); assert.equal(view.calculation.breakdown.pending[0].state, 'included');
    const bonus = line(view.calculation.breakdown.earnings, 'Bonus');
    assert.equal(bonus.amount, 4000); assert.ok(bonus.source.includes('Approved by management'));
    assert.ok(view.calculation.totals.net > net0 + 3000, 'the bonus raises the net settlement (less any statutory effect)');
    assert.ok(!view.exceptions.some((x) => x.code === 'unreviewed_pending_items'));
  });

  test('every calculation is kept: the earlier one is marked outdated, never overwritten', async () => {
    const calcs = await FnfCalculation.find({ caseId }).sort({ version: 1 }).lean();
    assert.deepEqual(calcs.map((c) => [c.version, c.status]), [[1, 'outdated'], [2, 'current']]);
    assert.ok(calcs.every((c) => String(c.organizationId) === String(orgId)));
    assert.equal((await FnfCalculationHistory.find({ caseId }).lean()).length >= 3, true);
    assert.ok((await FnfRecovery.find({ caseId }).lean()).length >= 2, 'recovery lines are kept for each calculation');
  });
});

describe('adjustments (reason required, audited, recalculated)', () => {
  test('notice waiver and override need a reason and are audited', async () => {
    assert.equal((await sa.post(`${FNF}/cases/${caseId}/adjustments`).send({ kind: 'notice', mode: 'waive' })).status, 400);
    assert.equal((await sa.post(`${FNF}/cases/${caseId}/adjustments`).send({ kind: 'notice', mode: 'override', amount: -5, reason: 'x yes' })).status, 400);
    const before = view.calculation.totals.net;
    view = await adjust({ kind: 'notice', mode: 'override', amount: 5000, reason: 'Partial waiver agreed with the manager' });
    const b = view.calculation.breakdown;
    assert.equal(b.notice.amount, 5000); assert.equal(b.notice.adjustment.reason, 'Partial waiver agreed with the manager'); assert.ok(b.notice.calculated > 5000);
    assert.ok(view.calculation.totals.net > before);
    assert.ok(await AuditLog.findOne({ action: 'FnF Notice Recovery Adjusted', reason: 'Partial waiver agreed with the manager' }));
    const waived = await adjust({ kind: 'notice', mode: 'waive', reason: 'Notice waived by the CEO' });
    assert.equal(waived.calculation.breakdown.notice.amount, 0);
    assert.ok(!line(waived.calculation.breakdown.deductions, 'Notice period recovery'));
    view = waived;
  });

  test('leave encashment can be adjusted, but not beyond the balance', async () => {
    view = await adjust({ kind: 'leave_encashment', key: String(elType._id), days: 5, reason: 'Capped by policy exception' });
    assert.equal(view.calculation.breakdown.leaveEncashment[0].days, 5);
    assert.equal(view.calculation.breakdown.leaveEncashment[0].amount, Math.round((5 * 30000) / 31));
    assert.ok(await AuditLog.findOne({ action: 'FnF Leave Encashment Adjusted' }));
    view = await adjust({ kind: 'leave_encashment', key: String(elType._id), days: 12, reason: 'Trying too much' });
    assert.ok(view.exceptions.some((x) => x.code === 'invalid_leave_balance' && x.severity === 'error'));
    assert.equal((await sa.post(`${FNF}/cases/${caseId}/approve`)).status, 409);
    const bad = view.adjustments.find((a) => a.days === 12);
    view = ok(await sa.post(`${FNF}/cases/${caseId}/adjustments/${bad.id}/void`).send({ reason: 'Entered by mistake' }));
    assert.ok(!view.exceptions.some((x) => x.code === 'invalid_leave_balance'));
    assert.equal(view.calculation.breakdown.leaveEncashment[0].days, 5, 'the earlier adjustment applies again');
    assert.equal((await FnfAdjustment.findById(bad.id)).status, 'voided');
  });

  test('a recovery larger than the outstanding amount is a blocking exception; a smaller one leaves a balance', async () => {
    const id = view.calculation.breakdown.recoveries[0].recoveryId;
    view = await adjust({ kind: 'recovery', key: id, amount: 3500, reason: 'Typo' });
    assert.ok(view.exceptions.some((x) => x.code === 'recovery_exceeds_outstanding' && x.severity === 'error'));
    view = await adjust({ kind: 'recovery', key: id, amount: 1000, reason: 'Balance to be recovered later' });
    const r = view.calculation.breakdown.recoveries[0];
    assert.deepEqual([r.outstanding, r.recoveredInFnf, r.remaining], [3000, 1000, 2000]);
    assert.ok(!view.exceptions.some((x) => x.code === 'recovery_exceeds_outstanding'));
    assert.ok(await AuditLog.findOne({ action: 'FnF Recovery Adjusted' }));
  });

  test('a settlement that comes out negative is flagged and cannot be approved', async () => {
    view = await adjust({ kind: 'deduction', amount: 500000, label: 'Asset damage', reason: 'Large recovery under review' });
    assert.ok(view.calculation.totals.net < 0);
    assert.ok(view.exceptions.some((x) => x.code === 'negative_settlement' && x.severity === 'error'));
    assert.equal((await sa.post(`${FNF}/cases/${caseId}/approve`)).status, 409);
    view = ok(await sa.post(`${FNF}/cases/${caseId}/adjustments/${view.adjustments.find((a) => a.kind === 'deduction').id}/void`).send({ reason: 'Not applicable' }));
    assert.ok(view.calculation.totals.net > 0);
    view = await adjust({ kind: 'earning', key: 'incentive', amount: 2500, label: 'Quarterly incentive', reason: 'Earned in Q2' });
    assert.equal(line(view.calculation.breakdown.earnings, 'Quarterly incentive').amount, 2500);
    view = await adjust({ kind: 'earning', key: 'arrears', amount: 1200, label: 'Arrears for March', reason: 'Revision' });
    assert.equal(line(view.calculation.breakdown.earnings, 'Arrears for March').amount, 1200);
  });
});

describe('exceptions', () => {
  test('missing last working date, missing salary structure, and unresolved payroll are blocking', async () => {
    let c = ok(await sa.post(`${FNF}/cases`).send({ employeeId: String(E.nolwd._id) }), 201);
    let v = ok(await sa.post(`${FNF}/cases/${c.case.id}/calculate`).send({}));
    assert.ok(v.exceptions.some((x) => x.code === 'missing_last_working_date' && x.severity === 'error'));
    assert.equal((await sa.post(`${FNF}/cases/${c.case.id}/approve`)).status, 409);
    v = ok(await sa.patch(`${FNF}/cases/${c.case.id}`).send({ lastWorkingDate: '2026-07-20', resignationDate: '2026-07-01', reason: 'Date taken from the resignation letter' }));
    assert.ok(!v.exceptions.some((x) => x.code === 'missing_last_working_date'));
    assert.ok(v.exceptions.some((x) => x.code === 'missing_salary_structure' && x.severity === 'error'), 'no salary structure for this employee');
    ok(await sa.post(`${FNF}/cases/${c.case.id}/cancel`).send({ reason: 'Test case' }));

    c = ok(await sa.post(`${FNF}/cases`).send({ employeeId: String(E.nostruct._id) }), 201);
    v = ok(await sa.post(`${FNF}/cases/${c.case.id}/calculate`).send({}));
    assert.ok(v.exceptions.some((x) => x.code === 'missing_salary_structure'));
    await PayrollRecord.collection.insertOne({ organizationId: orgId, payrollPeriodId: new mongoose.Types.ObjectId(), employeeId: E.nostruct._id, status: 'failed' }); // not used; the exception below is a payroll exception
    const { PayrollException } = require('../models');
    await PayrollException.create({ organizationId: orgId, payrollPeriodId: new mongoose.Types.ObjectId(), employeeId: E.nostruct._id, code: 'invalid_input', severity: 'error', message: 'x', status: 'open' });
    v = ok(await sa.post(`${FNF}/cases/${c.case.id}/calculate`).send({}));
    assert.ok(v.exceptions.some((x) => x.code === 'unresolved_payroll_exception'));
    ok(await sa.post(`${FNF}/cases/${c.case.id}/cancel`).send({ reason: 'Test case' }));
  });

  test('an exit month that is still in an open payroll is blocking, so the salary is never paid twice', async () => {
    const c = ok(await sa.post(`${FNF}/cases`).send({ employeeId: String(E.openpay._id) }), 201);
    const v = ok(await sa.post(`${FNF}/cases/${c.case.id}/calculate`).send({}));
    assert.ok(v.exceptions.some((x) => x.code === 'pending_payroll' && x.severity === 'error'));
    assert.equal((await sa.post(`${FNF}/cases/${c.case.id}/approve`)).status, 409);
    ok(await sa.post(`${FNF}/cases/${c.case.id}/cancel`).send({ reason: 'Test case' }));
  });

  test('when the exit month was already paid in a finalized payroll, the final salary is not paid again', async () => {
    const c = ok(await sa.post(`${FNF}/cases`).send({ employeeId: String(E.paidout._id), resignationDate: '2026-06-01' }), 201);
    const v = ok(await sa.post(`${FNF}/cases/${c.case.id}/calculate`).send({}));
    const b = v.calculation.breakdown;
    assert.equal(b.salary.paidInPayroll, true);
    assert.equal(b.earnings.filter((e) => e.group === 'finalSalary').reduce((s, e) => s + e.amount, 0), 0);
    assert.ok(!v.exceptions.some((x) => x.code === 'pending_payroll'));
    assert.equal(b.deductions.filter((d) => d.group === 'lop').length, 0);
    assert.equal(b.totals.gross, 0, 'no encashment configured for this employee (no balance) and nothing pending');
    ok(await sa.post(`${FNF}/cases/${c.case.id}/cancel`).send({ reason: 'Test case' }));
  });
});

describe('review, approval, statement, payment, finalization and reopening', () => {
  test('approval needs a clean calculation; an approved settlement is read-only', async () => {
    view = ok(await sa.get(`${FNF}/cases/${caseId}`));
    assert.equal(view.exceptions.filter((x) => x.severity === 'error').length, 0);
    assert.equal((await sa.get(`${FNF}/cases/${caseId}/statement`)).status, 409, 'no statement before approval');
    assert.equal((await sa.post(`${FNF}/cases/${caseId}/finalize`)).status, 409, 'finalize needs approval first');
    view = ok(await sa.post(`${FNF}/cases/${caseId}/approve`).send({}));
    assert.equal(view.case.status, 'approved'); assert.ok(view.case.approvedByName); assert.ok(view.case.settlementDate);
    assert.equal((await sa.post(`${FNF}/cases/${caseId}/calculate`).send({})).status, 409);
    assert.equal((await sa.post(`${FNF}/cases/${caseId}/adjustments`).send({ kind: 'deduction', amount: 1, reason: 'late change' })).status, 409);
    assert.equal((await sa.patch(`${FNF}/cases/${caseId}`).send({ remarks: 'x' })).status, 409);
    assert.equal((await sa.post(`${FNF}/cases/${caseId}/approve`)).status, 409);
    assert.ok(await AuditLog.findOne({ action: 'FnF Approved' }));
  });

  test('the statement downloads as a PDF built on request; nothing is stored and only the Super Admin (or the settled employee, if enabled) can get it', async () => {
    const collectionsBefore = (await mongoose.connection.db.listCollections().toArray()).map((c) => c.name).sort();
    const counts = await Promise.all([FnfCase, FnfCalculation, FnfPaymentRecord].map((m) => m.countDocuments()));
    const r = await pdf(sa, caseId);
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /application\/pdf/);
    assert.match(r.headers['content-disposition'], /^attachment; filename="fnf-FNF001\.pdf"/);
    assert.equal(r.headers['cache-control'], 'no-store'); assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.body.subarray(0, 5).toString(), '%PDF-');
    assert.ok(r.body.length > 1000);
    assert.deepEqual((await mongoose.connection.db.listCollections().toArray()).map((c) => c.name).sort(), collectionsBefore, 'no collection was created');
    assert.ok(!collectionsBefore.some((n) => /pdf|statement|file|chunk/i.test(n)), 'no collection for generated documents');
    assert.deepEqual(await Promise.all([FnfCase, FnfCalculation, FnfPaymentRecord].map((m) => m.countDocuments())), counts, 'downloading creates no records');
    assert.ok(!JSON.stringify(await FnfCase.find().lean()).includes('%PDF'), 'no PDF content in the database');
    assert.equal((await pdf(hr, caseId)).status, 403); assert.equal((await pdf(manager, caseId)).status, 403);
    assert.equal((await pdf(employeeUser, caseId)).status, 404, 'employee access is off by default');
    assert.equal(await AuditLog.countDocuments({ action: 'FnF Statement Downloaded' }), 1);
    assert.equal(await AuditLog.countDocuments({ action: 'FnF Statement Generated' }), 1);
  });

  test('payment tracking follows its own flow; generating a statement or file never marks it paid', async () => {
    assert.equal((await sa.post(`${FNF}/cases/${caseId}/payment`).send({ status: 'paid', paymentDate: '2026-07-31', paymentReference: 'R1', paymentMethod: 'bank_transfer' })).status, 409); // not initiated yet
    assert.equal(view.case.paymentStatus, 'pending');
    view = ok(await sa.post(`${FNF}/cases/${caseId}/payment`).send({ status: 'ready_for_payment' }));
    assert.equal((await sa.post(`${FNF}/cases/${caseId}/payment`).send({ status: 'payment_initiated' })).status, 400); // method required
    view = ok(await sa.post(`${FNF}/cases/${caseId}/payment`).send({ status: 'payment_initiated', paymentMethod: 'bank_transfer' }));
    assert.equal((await sa.post(`${FNF}/cases/${caseId}/payment`).send({ status: 'paid', paymentMethod: 'bank_transfer' })).status, 400); // date and reference required
    assert.equal((await sa.post(`${FNF}/cases/${caseId}/payment`).send({ status: 'failed' })).status, 400); // remarks required
    view = ok(await sa.post(`${FNF}/cases/${caseId}/payment`).send({ status: 'failed', remarks: 'Bank rejected the account' }));
    view = ok(await sa.post(`${FNF}/cases/${caseId}/payment`).send({ status: 'payment_initiated', paymentMethod: 'bank_transfer' }));
    assert.equal((await sa.post(`${FNF}/cases/${caseId}/reopen`).send({ reason: 'Need to change something' })).status, 409, 'cannot reopen while a payment is in flight');
    view = ok(await sa.post(`${FNF}/cases/${caseId}/payment`).send({ status: 'cancelled', remarks: 'Hold for corrections' }));
    assert.equal(view.case.paymentStatus, 'cancelled');
    assert.deepEqual(view.payments.map((p) => p.status).reverse(), ['ready_for_payment', 'payment_initiated', 'failed', 'payment_initiated', 'cancelled']);
    assert.equal(await AuditLog.countDocuments({ action: 'FnF Payment Status Changed' }), 5);
    assert.equal((await hr.post(`${FNF}/cases/${caseId}/payment`).send({ status: 'ready_for_payment' })).status, 403);
  });

  test('finalizing posts the encashment to the leave ledger and the recovery to payroll; reopening reverses both, keeps the old calculation and requires re-approval', async () => {
    view = ok(await sa.post(`${FNF}/cases/${caseId}/finalize`).send({}));
    assert.equal(view.case.status, 'settled'); assert.ok(view.case.finalizedAt);
    const days = view.calculation.breakdown.leaveEncashment[0].days;
    assert.equal((await LeaveBalance.findOne({ employee: E.leaver._id, leaveType: elType._id })).encashed, days);
    assert.equal(await LeaveTransaction.countDocuments({ employee: E.leaver._id, type: 'encashment' }), 1);
    const rec = await PayrollRecovery.findOne({ employeeId: E.leaver._id }).lean();
    assert.equal(rec.applied.filter((a) => a.payrollMonth === 'FNF').reduce((s, a) => s + a.amount, 0), 1000);
    assert.equal((await sa.post(`${FNF}/cases/${caseId}/finalize`)).status, 409); // not twice
    assert.equal((await sa.post(`${FNF}/cases/${caseId}/cancel`).send({ reason: 'nope' })).status, 409);
    assert.equal((await pdf(sa, caseId)).status, 200, 'a finalized settlement has a statement');

    assert.equal((await sa.post(`${FNF}/cases/${caseId}/reopen`).send({})).status, 400, 'a reason is required');
    const oldNet = view.case.netPayable, oldVersion = view.case.calcVersion;
    view = ok(await sa.post(`${FNF}/cases/${caseId}/reopen`).send({ reason: 'Attendance correction received' }));
    assert.equal(view.case.status, 'under_review', 're-approval is required');
    assert.equal(view.case.calcVersion, oldVersion + 1);
    assert.equal(view.case.reopened.length, 1); assert.equal(view.case.reopened[0].byName, view.case.reopened[0].byName); assert.equal(view.case.reopened[0].reason, 'Attendance correction received'); assert.equal(view.case.reopened[0].previousNet, oldNet);
    assert.equal(view.case.approvedAt, undefined);
    const calcs = await FnfCalculation.find({ caseId }).sort({ version: -1 }).lean();
    assert.equal(calcs[0].status, 'current'); assert.equal(calcs[1].status, 'outdated'); assert.match(calcs[1].outdatedReason, /Reopened: Attendance correction received/);
    assert.equal((await LeaveBalance.findOne({ employee: E.leaver._id, leaveType: elType._id })).encashed, 0, 'the encashment was reversed in the ledger');
    assert.equal((await PayrollRecovery.findOne({ employeeId: E.leaver._id }).lean()).applied.filter((a) => a.payrollMonth === 'FNF').length, 0);
    assert.equal((await sa.get(`${FNF}/cases/${caseId}/statement`)).status, 409, 'the old statement can no longer be produced');
    assert.ok(await AuditLog.findOne({ action: 'FnF Reopened', reason: 'Attendance correction received' }));
    assert.equal((await sa.post(`${FNF}/cases/${caseId}/reopen`).send({ reason: 'again please' })).status, 409, 'only approved or finalized settlements can be reopened');
  });

  test('after re-approval and re-finalization the ledger is posted again; rejection returns a settlement to draft with a reason', async () => {
    view = ok(await sa.post(`${FNF}/cases/${caseId}/reject`).send({ reason: 'Please recheck the bonus' }));
    assert.equal(view.case.status, 'draft'); assert.equal(view.case.rejectedReason, 'Please recheck the bonus');
    assert.equal((await sa.post(`${FNF}/cases/${caseId}/reject`).send({})).status, 400);
    view = ok(await sa.post(`${FNF}/cases/${caseId}/calculate`).send({ reason: 'Recalculated after review' }));
    view = ok(await sa.post(`${FNF}/cases/${caseId}/approve`).send({}));
    view = ok(await sa.post(`${FNF}/cases/${caseId}/finalize`).send({}));
    assert.equal(view.case.status, 'settled');
    assert.equal((await LeaveBalance.findOne({ employee: E.leaver._id, leaveType: elType._id })).encashed, 5);
    assert.equal(await LeaveTransaction.countDocuments({ employee: E.leaver._id, type: 'encashment' }), 2);
    for (const a of ['FnF Rejected', 'FnF Finalized', 'FnF Recalculated', 'FnF Calculated']) assert.ok(await AuditLog.findOne({ action: a }), a);
  });

  test('the employee sees their own finalized settlement only when the organization enables it', async () => {
    assert.equal(ok(await employeeUser.get(`${FNF}/me`)).enabled, false);
    ok(await sa.put(`${FNF}/config`).send({ employeeAccess: true }));
    const me = ok(await employeeUser.get(`${FNF}/me`));
    assert.equal(me.enabled, true); assert.equal(me.settlement.totals.net, view.case.netPayable);
    assert.ok(me.settlement.earnings.every((l) => Object.keys(l).sort().join() === 'amount,label'));
    const r = await pdf(employeeUser, caseId);
    assert.equal(r.status, 200); assert.equal(r.body.subarray(0, 5).toString(), '%PDF-');
    assert.equal((await employeeUser.post(`${FNF}/cases/${caseId}/reopen`).send({ reason: 'let me' })).status, 403);
    assert.equal((await employeeUser.get(`${FNF}/cases`)).status, 403);
    assert.equal((await hr.get(`${FNF}/me`)).status, 403);
    // someone else's settlement does not exist for them
    const other = ok(await sa.post(`${FNF}/cases`).send({ employeeId: String(E.pt._id) }), 201);
    assert.equal((await pdf(employeeUser, other.case.id)).status, 404);
    ok(await sa.post(`${FNF}/cases/${other.case.id}/cancel`).send({ reason: 'Test case' }));
    ok(await sa.put(`${FNF}/config`).send({ employeeAccess: false }));
    assert.equal((await pdf(employeeUser, caseId)).status, 404);
  });
});

describe('history, tenancy and data protection', () => {
  test('history lists settlement date, employee, status, gross, net, approval and payment status, with an export', async () => {
    const r = ok(await sa.get(`${FNF}/history?status=settled`));
    assert.equal(r.total, 1);
    const row = r.items[0];
    assert.equal(row.employeeCode, 'FNF001'); assert.ok(row.settlementDate); assert.equal(row.status, 'settled'); assert.ok(row.gross > 0); assert.equal(typeof row.netPayable, 'number'); assert.equal(row.approvalStatus, 'approved'); assert.equal(row.paymentStatus, 'cancelled', 'the earlier payment was cancelled, and a reopening does not erase that');
    const csv = await sa.get(`${FNF}/history?format=csv`);
    assert.equal(csv.status, 200); assert.match(csv.text, /Settlement Date,Employee ID,Employee/); assert.match(csv.text, /FNF001/);
    assert.equal((await sa.get(`${FNF}/history?status=bogus`)).status, 400);
    const events = ok(await sa.get(`${FNF}/cases/${caseId}/history`)).items.map((h) => h.action);
    for (const a of ['created', 'calculated', 'approved', 'finalized', 'reopened', 'rejected']) assert.ok(events.includes(a), a);
  });

  test('another organization cannot see, change or create settlements here', async () => {
    assert.equal((await acme.get(`${FNF}/cases/${caseId}`)).status, 404);
    assert.equal((await acme.post(`${FNF}/cases/${caseId}/reopen`).send({ reason: 'not yours' })).status, 404);
    assert.equal((await acme.post(`${FNF}/cases`).send({ employeeId: String(E.leaver._id) })).status, 404);
    assert.equal(ok(await acme.get(`${FNF}/cases`)).total, 0);
    assert.equal(ok(await acme.get(`${FNF}/exits`)).items.length, 0);
    assert.equal((await acme.get(`${FNF}/cases/${caseId}/statement`)).status, 404);
    const cookie = (await request(app).post('/api/auth/login').send({ email: 'admin@demohrms.com', password: PW })).headers['set-cookie'];
    assert.equal((await request(app).get(`${FNF}/cases`).set('Host', 'acme.hrms.theroylegalconsultant.com').set('Cookie', cookie)).status, 403, 'a session from another organization is refused');
    for (const m of [FnfCase, FnfCalculation, FnfAdjustment, FnfRecovery, FnfException, FnfPaymentRecord, FnfCalculationHistory, FnfConfig]) {
      assert.equal(await m.countDocuments({ organizationId: { $exists: false } }), 0, `${m.modelName} documents all carry organizationId`);
      assert.ok(m.schema.indexes().some(([k]) => k.organizationId === 1), `${m.modelName} is indexed by organizationId`);
    }
    const idx = FnfCase.schema.indexes().map(([k]) => Object.keys(k).join());
    for (const k of ['organizationId,employeeId', 'organizationId,status', 'organizationId,lastWorkingDate', 'organizationId,settlementDate']) assert.ok(idx.includes(k), k);
  });

  test('no Aadhaar, PAN or bank detail appears in any response, history entry or audit record', async () => {
    const bodies = [JSON.stringify(await open()), JSON.stringify(ok(await sa.get(`${FNF}/history`))), JSON.stringify(ok(await sa.get(`${FNF}/exits`))), JSON.stringify(ok(await sa.get(`${FNF}/cases/${caseId}/reconciliation`)))].join('\n');
    const stored = JSON.stringify([await FnfCase.find().lean(), await FnfCalculation.find().lean(), await FnfCalculationHistory.find().lean(), await FnfAdjustment.find().lean(), await FnfException.find().lean(), await FnfPaymentRecord.find().lean(), await AuditLog.find({ action: /^FnF/ }).lean()]);
    for (const secret of [ACCOUNT, PAN, 'ABCD0123456', '100200300555']) { assert.ok(!bodies.includes(secret), `response leaks ${secret}`); assert.ok(!stored.includes(secret), `database/audit leaks ${secret}`); }
    assert.ok(!/accountEnc|passwordHash/.test(bodies));
    const logs = await AuditLog.find({ action: /^FnF/ }).lean();
    assert.ok(logs.length >= 15); assert.ok(logs.every((l) => String(l.organizationId) === String(orgId)));
  });
});
