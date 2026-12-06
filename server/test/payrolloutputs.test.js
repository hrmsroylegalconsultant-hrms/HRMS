// Payroll Phase 4: payslips (generated on request, never stored), payroll and statutory reports, statutory and bank exports, disbursement tracking,
// accounting export, reconciliation, reopening, and access rules. Runs against the throwaway hrms_test database with test data created through the API.
process.env.NODE_ENV = 'test';
require('dotenv').config({ quiet: true });
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const seed = require('../seed');
const app = require('../app');
const { Organization, User, Employee, Attendance, CtcComponent, PfConfig, StatutoryRule, PayrollPeriod, PayrollRecord, PayrollStatutoryRecord, PayrollOutput, BankDisbursement, AuditLog } = require('../models');

const PW = process.env.SEED_PASSWORD || 'Demo@12345';
const ok = (r, s = 200) => { assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
const as = async (email, host, pw = PW) => { const a = request.agent(app); if (host) a.set('Host', host); ok(await a.post('/api/auth/login').send({ email, password: pw })); return a; };
const CT = '/api/compensation', PR = '/api/payroll', OUT = `${PR}/outputs`;
const JUNE = { payrollMonth: '2026-06', startDate: '2026-06-01', endDate: '2026-06-30', cutoffDate: '2026-06-25', paymentDate: '2026-07-01' };
const ACCOUNT = '123456789012'; // test value; must never appear in responses or audit entries
let sa, employeeUser, acme, hr, orgId, june, reopenedRecord;
const E = {};
const dates = (from, to) => { const out = []; for (let d = Date.parse(from); d <= Date.parse(to); d += 864e5) out.push(new Date(d)); return out; };
const present = (e, from, to) => Attendance.insertMany(dates(from, to).map((date) => ({ organizationId: orgId, employee: e._id, date, status: 'present' })));

before(async () => {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: 'hrms_test' });
  await seed({ reset: true });
  await Promise.all([CtcComponent.init(), PayrollPeriod.init(), PayrollRecord.init(), PayrollOutput.init(), BankDisbursement.init()]);
  [sa, hr] = await Promise.all(['admin', 'hr'].map((n) => as(`${n}@demohrms.com`)));
  employeeUser = await as('employee@demohrms.com');
  orgId = (await Organization.findOne({ code: 'RLC' }))._id;
  await Organization.updateOne({ _id: orgId }, { legalName: 'Roy Legal Test LLP', logo: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=' });
  const other = await Organization.create({ name: 'Acme', code: 'ACM', subdomain: 'acme' });
  await User.create({ organizationId: other._id, email: 'sa@acme.test', name: 'Acme SA', role: 'super_admin', passwordHash: await bcrypt.hash('Acme@12345', 4) });
  acme = await as('sa@acme.test', 'acme.hrms.theroylegalconsultant.com', 'Acme@12345');

  // salary structure (test data): BASIC, an allowance, PF 12% / 12% on BASIC
  const comp = (o) => ({ effectiveFrom: '2026-01-01', status: 'active', frequency: 'monthly', type: 'earning', calculationType: 'fixed', amount: 0, ...o });
  for (const c of [
    comp({ name: 'Basic', code: 'BASIC', amount: 30000, basicWage: true, displayOrder: 1 }),
    comp({ name: 'Special Allowance', code: 'SPL', amount: 5000, displayOrder: 2 }),
    comp({ name: 'PF Employee', code: 'PFEE', type: 'deduction', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employee' }, displayOrder: 3 }),
    comp({ name: 'PF Employer', code: 'PFER', type: 'employer_contribution', calculationType: 'statutory', statutory: { kind: 'pf', side: 'employer' }, displayOrder: 4 }),
  ]) ok(await sa.post(`${CT}/ctc-components`).send(c), 201);
  await StatutoryRule.updateMany({ organizationId: orgId, ruleType: 'tds' }, { status: 'inactive' }); // the seeded TDS rules would demand PAN and a tax regime for these test employees
  await PfConfig.deleteMany({ organizationId: orgId }); // the default EPF configuration (seeded for every organization) would overlap this test's own
  ok(await sa.post(`${CT}/pf-configs`).send({ employeeRate: 12, employerRate: 12, wageCeiling: 15000, epsWageCeiling: 15000, applicableComponents: ['BASIC'], effectiveFrom: '2026-01-01', effectiveTo: '2026-09-16', status: 'active' }), 201); // ceiling 15,000 until 16 Sep 2026 ...
  ok(await sa.post(`${CT}/pf-configs`).send({ employeeRate: 12, employerRate: 12, wageCeiling: 25000, epsWageCeiling: 25000, applicableComponents: ['BASIC'], effectiveFrom: '2026-09-17', status: 'active' }), 201); // ... and 25,000 from 17 Sep 2026

  await Employee.updateMany({ organizationId: orgId }, { payrollEligible: false });
  const tmpl = await Employee.findOne({ organizationId: orgId, employeeId: 'RLC0004' });
  const mk = (n, code) => Employee.create({ organizationId: orgId, employeeId: code, firstName: n, lastName: 'Slip', officialEmail: `${n.toLowerCase()}@slip.test`, departmentId: tmpl.departmentId, designationId: tmpl.designationId, locationId: tmpl.locationId, currentState: 'West Bengal', dateOfJoining: new Date('2025-01-01') });
  E.steady = await mk('Steady', 'SLP001');
  E.revised = await mk('Revised', 'SLP002');
  E.lop = await mk('Lopper', 'SLP003');
  for (const k of ['steady', 'revised', 'lop']) ok(await sa.post(`${CT}/assignments`).send({ employeeId: E[k]._id, effectiveFrom: '2026-01-01', state: 'West Bengal', inputs: { BASIC: 30000 } }), 201);
  for (const k of ['steady', 'revised', 'lop']) await present(E[k], '2026-06-01', '2026-06-30');
  await Attendance.updateMany({ organizationId: orgId, employee: E.lop._id, date: { $in: dates('2026-06-02', '2026-06-04') } }, { status: 'absent' }); // loss of pay
  await Employee.updateOne({ _id: E.steady._id }, { 'statutoryInfo.uan': '100200300401' });
  await Employee.updateOne({ _id: E.revised._id }, { 'statutoryInfo.uan': '100200300402' });
  // the employee login is linked to one of the test employees, so their own-payslip access can be tested
  await User.updateOne({ email: 'employee@demohrms.com' }, { employeeId: E.steady._id });

  june = ok(await sa.post(`${PR}/periods`).send(JUNE), 201);
  june = ok(await sa.post(`${PR}/periods/${june.id}/process`).send({}));
  for (const a of ['review', 'approve', 'finalize']) june = ok(await sa.post(`${PR}/periods/${june.id}/${a}`).send({}));
  assert.equal(june.status, 'finalized');
}, { timeout: 240000 });
after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });

const payslip = (agent, k, p = june) => agent.get(`${OUT}/payslips/periods/${p.id}/employees/${E[k]._id}/download`).buffer(true).parse((res, cb) => { const b = []; res.on('data', (c) => b.push(c)); res.on('end', () => cb(null, Buffer.concat(b))); });
const recOf = (k) => PayrollRecord.findOne({ organizationId: orgId, payrollPeriodId: june.id, employeeId: E[k]._id }).lean();

describe('payslip generation and download', () => {
  test('a finalized payslip downloads as a PDF and nothing is stored', async () => {
    const before = await PayrollOutput.countDocuments({ organizationId: orgId });
    const collections = (await mongoose.connection.db.listCollections().toArray()).map((c) => c.name);
    assert.ok(!collections.some((n) => /payslip/i.test(n)), 'no payslip collection exists');
    const r = await payslip(sa, 'steady');
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /application\/pdf/);
    assert.match(r.headers['content-disposition'], /^attachment; filename="payslip-SLP001-2026-06\.pdf"/);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.body.subarray(0, 5).toString(), '%PDF-');
    assert.equal(await PayrollOutput.countDocuments({ organizationId: orgId }), before, 'no output record is created for a payslip');
  });

  test('the payslip uses the finalized record: its totals and line items match what was stored', async () => {
    const O = require('../payrollOutputs');
    const rec = await recOf('steady');
    const d = await O.payslipOf(orgId, await PayrollPeriod.findById(june.id).lean(), E.steady._id);
    assert.equal(d.totals.gross, rec.grossEarnings);
    assert.equal(d.totals.netPay, rec.netPay);
    assert.equal(d.totals.employerContributions, rec.totalEmployerContributions);
    assert.equal(d.employee.code, 'SLP001');
    assert.ok(d.earnings.some((x) => x.name === 'Basic'));
    assert.ok(d.statutory.some((x) => x.name === 'Provident Fund'));
  });

  test('a download is audited with the employee, period, user and a reference, never the amounts', async () => {
    const entries = await AuditLog.find({ organizationId: orgId, action: 'Payslip Downloaded', employeeCode: 'SLP001' }).lean();
    assert.ok(entries.length >= 1);
    assert.match(entries[0].detail, /^Reference [0-9a-f-]{36}$/);
    assert.equal(entries[0].payrollMonth, '2026-06');
    assert.ok(entries.every((e) => !/\d{4,}/.test(e.detail.replace(/[0-9a-f-]{36}/, ''))), 'no amounts in the audit detail');
  });
});

describe('access to payslips', () => {
  test('an employee downloads their own payslip and not another employee\'s', async () => {
    assert.equal((await payslip(employeeUser, 'steady')).status, 200);
    const other = await payslip(employeeUser, 'revised');
    assert.equal(other.status, 403);
    assert.ok(!(other.body instanceof Buffer && other.body.subarray(0, 5).toString() === '%PDF-'));
  });

  test('HR Admin, unauthenticated users and another organization are refused', async () => {
    assert.equal((await payslip(hr, 'steady')).status, 403);
    assert.ok((await request(app).get(`${OUT}/payslips/periods/${june.id}/employees/${E.steady._id}/download`)).status >= 400, 'no session, no payslip');
    assert.equal((await hr.get(`${OUT}/payslips/summary?employeeId=${E.steady._id}`)).body.history?.length ?? 0, 0, 'HR Admin gets their own summary, never the one asked for');
    const cross = await payslip(acme, 'steady');
    assert.ok([403, 404].includes(cross.status));
  });

  test('an employee sees their finalized history and annual summary, without any file reference', async () => {
    const s = ok(await employeeUser.get(`${OUT}/payslips/summary?financialYear=2026-27`));
    assert.equal(s.history.length, 1);
    assert.equal(s.history[0].payrollMonth, '2026-06');
    assert.equal(s.annual.netPay, (await recOf('steady')).netPay);
    assert.ok(!JSON.stringify(s).match(/\.pdf|https?:\/\//));
  });
});

describe('outputs that need complete data', () => {
  test('the bank file is refused until every payee has a bank account', async () => {
    const r = await sa.get(`${OUT}/exports/bank?periodId=${june.id}`);
    assert.equal(r.status, 409);
    assert.ok(r.body.fields.problems.some((p) => p.code === 'missing_bank_info'));
  });

  test('bank details are stored encrypted, and the number never appears in responses or the audit log', async () => {
    ok(await sa.put(`${OUT}/employees/${E.steady._id}/bank-account`).send({ accountNumber: ACCOUNT, ifsc: 'HDFC0001234', bankName: 'HDFC Bank' }));
    ok(await sa.put(`${OUT}/employees/${E.revised._id}/bank-account`).send({ accountNumber: '998877665544', ifsc: 'ICIC0000456', bankName: 'ICICI' }));
    const emp = await Employee.findById(E.steady._id).lean();
    assert.ok(emp.bank.accountEnc && !emp.bank.accountEnc.includes(ACCOUNT));
    assert.equal(emp.bank.accountHint, '9012');
    assert.equal((await sa.put(`${OUT}/employees/${E.steady._id}/bank-account`).send({ accountNumber: '12', ifsc: 'BAD' })).status, 400);
    const logs = JSON.stringify(await AuditLog.find({ organizationId: orgId, action: 'Bank Account Updated' }).lean());
    assert.ok(!logs.includes(ACCOUNT));
    const hist = JSON.stringify(ok(await sa.get(`${OUT}/history?periodId=${june.id}`)));
    assert.ok(!hist.includes(ACCOUNT));
  });

  test('the statutory export is refused for a missing UAN and produced once it is complete', async () => {
    const r = await sa.get(`${OUT}/exports/statutory/pf?periodId=${june.id}`);
    assert.equal(r.status, 409);
    assert.ok(r.body.fields.problems.some((p) => p.code === 'missing_uan'));
    const v = ok(await sa.get(`${OUT}/periods/${june.id}/validation?output=pf`));
    assert.equal(v.ok, false);
    await Employee.updateOne({ _id: E.lop._id }, { 'statutoryInfo.uan': '100200300403' });
    const csv = await sa.get(`${OUT}/exports/statutory/pf?periodId=${june.id}`);
    assert.equal(csv.status, 200);
    assert.match(csv.headers['content-type'], /text\/csv/);
    assert.equal(csv.text.split(/\r\n/).filter(Boolean).length, 4, 'header and three members');
    assert.match(csv.text.split(/\r\n/)[0], /^UAN,Member Name/);
  });

  test('portal formats: EPFO ECR text and ESIC contribution template', async () => {
    const ecr = await sa.get(`${OUT}/exports/statutory/pf?periodId=${june.id}&format=portal`);
    assert.equal(ecr.status, 200);
    const lines = ecr.text.split(/\r\n/).filter(Boolean);
    assert.equal(lines.length, 3, 'no header, three members');
    for (const l of lines) {
      const f = l.split('#~#');
      assert.equal(f.length, 11);
      assert.ok(Number(f[4]) <= 15000 && Number(f[5]) === Number(f[4]), 'EPS and EDLI wages capped');
      assert.equal(Number(f[6]) - Number(f[7]), Number(f[8]), 'EPF-EPS difference');
    }
    const esi = await sa.get(`${OUT}/exports/statutory/esi?periodId=${june.id}&format=portal`);
    if (esi.status === 200) assert.match(esi.text.split(/\r\n/)[0], /^IP Number,IP Name,No of Days/);
    else assert.equal(esi.status, 409, 'refused only for incomplete ESI data');
  });

  test('the bank file lists the net pay of every payee and does not mark anything paid', async () => {
    ok(await sa.put(`${OUT}/employees/${E.lop._id}/bank-account`).send({ accountNumber: '555566667777', ifsc: 'SBIN0000789', bankName: 'SBI' }));
    const csv = await sa.get(`${OUT}/exports/bank?periodId=${june.id}`);
    assert.equal(csv.status, 200);
    assert.equal(csv.text.split(/\r\n/).filter(Boolean).length, 4, 'header and three payees');
    assert.ok(csv.text.includes(ACCOUNT), 'the bank file carries the account number for the bank');
    const recs = await PayrollRecord.find({ organizationId: orgId, payrollPeriodId: june.id }).lean();
    const d = ok(await sa.get(`${PR}/outputs/periods/${june.id}/disbursement`)).disbursement;
    assert.equal(d.status, 'file_generated');
    assert.equal(d.employeeCount, 3);
    assert.ok(Math.abs(d.totalAmount - recs.reduce((s, r) => s + r.netPay, 0)) < 0.02);
    assert.equal(d.outdated, false);
    assert.equal(d.paymentDate, null);
  });
});

describe('disbursement tracking', () => {
  test('statuses move in order and each step needs its details', async () => {
    const u = (to, body = {}) => sa.post(`${OUT}/periods/${june.id}/disbursement/status`).send({ to, ...body });
    assert.equal((await u('submitted')).status, 400, 'a bank file reference is needed');
    ok(await u('submitted', { bankFileReference: 'BF-2026-06-01' }));
    ok(await u('processing'));
    assert.equal((await u('paid', { paymentReference: 'UTR1' })).status, 400, 'a payment date is needed');
    const paid = ok(await u('paid', { paymentDate: '2026-07-01', paymentReference: 'UTR123456' }));
    assert.equal(paid.disbursement.status, 'paid');
    assert.equal(paid.disbursement.history.length >= 4, true);
    assert.equal((await u('cancelled', { remarks: 'too late' })).status, 409, 'a paid disbursement cannot be cancelled');
    assert.equal((await u('file_generated')).status, 400, 'the status cannot be set by hand');
  });

  test('a finished bank file cannot be regenerated over a paid disbursement', async () => {
    assert.equal((await sa.get(`${OUT}/exports/bank?periodId=${june.id}`)).status, 409);
  });
});

describe('accounting export and reconciliation', () => {
  test('the accounting export is refused until every account code is set, then balances to employer cost', async () => {
    const r = await sa.get(`${OUT}/exports/accounting?periodId=${june.id}`);
    assert.equal(r.status, 409);
    assert.ok(r.body.fields.problems.some((p) => p.code === 'unmapped_account'));
    const accounts = { salary: '5000', reimbursements: '5100', arrears: '5200', adjustments: '5300', employerContributions: '5400', employerContributionsPayable: '2400', employee_statutory: '2300', recoveries: '2500', other_deductions: '2600', net_pay: '2100', 'component:SPL': '5010' };
    ok(await sa.put(`${OUT}/config`).send({ accounting: { accounts } }));
    const j = ok(await sa.get(`${OUT}/exports/accounting?periodId=${june.id}&format=json`));
    assert.equal(j.balanced, true);
    const recs = await PayrollRecord.find({ organizationId: orgId, payrollPeriodId: june.id }).lean();
    const cost = recs.reduce((s, x) => s + x.employerCost, 0);
    assert.ok(Math.abs(j.debit - cost) < 0.02, `debits ${j.debit} equal employer cost ${cost}`);
    assert.ok(j.lines.some((l) => l.account === '5010'), 'the mapped component has its own account line');
  });

  test('reconciliation shows the bank and accounting differences, flagged when they are not zero', async () => {
    const rec = ok(await sa.get(`${OUT}/periods/${june.id}/reconciliation`));
    assert.equal(rec.status, 'reconciled');
    assert.equal(rec.differences.accounting, 0);
    assert.equal(rec.differences.bank, 0);
    assert.equal(rec.flags.length, 0);
    assert.equal(rec.problems.length, 0);
  });

  test('the configuration accepts only known columns and account keys', async () => {
    const bad = await sa.put(`${OUT}/config`).send({ bank: { columns: ['code', 'password'] }, accounting: { accounts: { hacked: '1' } } });
    assert.equal(bad.status, 400);
    assert.ok(bad.body.fields['bank.columns'] && bad.body.fields['accounting.accounts.hacked']);
  });
});

describe('reports and tax', () => {
  test('payroll and statutory reports run with filters and export as CSV; the list is recorded', async () => {
    const before = await PayrollOutput.countDocuments({ organizationId: orgId, kind: 'report' });
    const reg = ok(await sa.get(`${OUT}/reports/register?periodId=${june.id}`));
    assert.equal(reg.rows.length, 3);
    const pf = ok(await sa.get(`${OUT}/reports/statutory-pf?periodId=${june.id}`));
    assert.equal(pf.rows.length, 3);
    const csv = await sa.get(`${OUT}/reports/earnings?periodId=${june.id}&format=csv`);
    assert.equal(csv.status, 200);
    assert.match(csv.text, /^Month,Employee ID,Name/);
    const none = ok(await sa.get(`${OUT}/reports/register?periodId=${june.id}&department=Nowhere`));
    assert.equal(none.rows.length, 0);
    assert.equal((await sa.get(`${OUT}/reports/bogus`)).status, 404);
    assert.ok((await PayrollOutput.countDocuments({ organizationId: orgId, kind: 'report' })) > before);
  });

  test('the TDS annual summary is produced from finalized statutory records (none here: no tax regime configured)', async () => {
    const t = ok(await sa.get(`${OUT}/tax/annual?financialYear=2026-27`));
    assert.ok(Array.isArray(t.rows));
    assert.equal((await hr.get(`${OUT}/tax/annual?financialYear=2026-27`)).status, 403);
  });
});

describe('reopening', () => {
  test('reopening marks earlier outputs outdated, blocks payslips until finalized again, and the next payslip is the latest', async () => {
    const reopened = ok(await sa.post(`${PR}/periods/${june.id}/reopen`).send({ reason: 'Correction after review' }));
    assert.equal(reopened.status, 'under_review');
    const outdated = await PayrollOutput.countDocuments({ organizationId: orgId, periodIds: june.id, status: 'outdated' });
    assert.ok(outdated >= 2, 'reports and exports made earlier are outdated');
    const d = await BankDisbursement.findOne({ organizationId: orgId, payrollPeriodId: june.id }).lean();
    assert.equal(d.status, 'paid', 'a payment already made is not undone by a reopen');
    assert.equal(d.outdated, true, 'but it is flagged: the file must be made again before anything else is submitted');
    assert.equal((await payslip(sa, 'steady')).status, 409, 'a reopened payroll has no payslips');
    assert.equal((await sa.get(`${OUT}/exports/bank?periodId=${june.id}`)).status, 409, 'the period is not finalized');

    june = ok(await sa.post(`${PR}/periods/${june.id}/recalculate`).send({ reason: 'Recalculated after correction' }));
    for (const a of ['review', 'approve', 'finalize']) june = ok(await sa.post(`${PR}/periods/${june.id}/${a}`).send({}));
    reopenedRecord = await recOf('steady');
    assert.ok(reopenedRecord.calcVersion >= 2, 'the record carries the new calculation version');
    const r = await payslip(sa, 'steady');
    assert.equal(r.status, 200, 'the payslip is generated from the latest finalized payroll');
    ok(await sa.get(`${OUT}/reports/register?periodId=${june.id}`)); // regenerated from the new calculation
    const hist = ok(await sa.get(`${OUT}/history?periodId=${june.id}`)).items;
    assert.ok(hist.some((h) => h.status === 'outdated'));
    assert.ok(hist.some((h) => h.status === 'current' && h.kind === 'report'));
  });

  test('the employee summary keeps the calculation history intact; output metadata has no amounts', async () => {
    const h = ok(await sa.get(`${PR}/periods/${june.id}/records/${E.steady._id}/history`));
    assert.ok(h.items.length >= 2, 'every calculation version is kept');
    const hist = JSON.stringify(ok(await sa.get(`${OUT}/history`)));
    assert.ok(!/netPay|grossEarnings/.test(hist));
  });
});

describe('PF wage ceiling by date', () => {
  test('15,000 up to 16 Sep 2026 and 25,000 from 17 Sep 2026', async () => {
    const C = require('../ctc');
    const pfs = await PfConfig.find({ organizationId: orgId, status: 'active' }).lean();
    const at = (d) => C.pickPf(pfs, { asOf: new Date(d) })?.wageCeiling;
    assert.equal(at('2026-06-15'), 15000); assert.equal(at('2026-09-16'), 15000);
    assert.equal(at('2026-09-17'), 25000); assert.equal(at('2026-11-01'), 25000);
  });
});
